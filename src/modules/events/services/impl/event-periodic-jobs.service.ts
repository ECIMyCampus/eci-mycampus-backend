import { buildEventReminder1hDraft } from '../../../../shared/application/event-notification-payloads';
import type { ITransactionalOutboxWriter } from '../../../../shared/application/outbox';
import type { IUnitOfWork } from '../../../../shared/application/unit-of-work';
import type { AppLogger } from '../../../../shared/utils/logger';
import type { PeriodicJobRunContext } from '../../../notifications';
import type { IEventMaintenanceRepository } from '../../repositories/event-maintenance.repository';

export const EVENT_REMINDER_1H_WINDOW_MS = 60 * 60 * 1_000;
export const DEFAULT_REMINDER_BATCH_SIZE = 100;
export const DEFAULT_ARCHIVE_BATCH_SIZE = 100;
export const DEFAULT_MAX_BATCHES_PER_TICK = 25;

export interface EventPeriodicJobsOptions {
  readonly reminderBatchSize?: number;
  readonly archiveBatchSize?: number;
  readonly maxBatchesPerTick?: number;
  readonly logger?: AppLogger;
}

export interface DispatchRemindersSummary {
  readonly claimedCount: number;
  readonly inAppCreatedCount: number;
  readonly emailOutboxCreatedCount: number;
  readonly skippedByPreferenceCount: number;
  readonly batchesProcessed: number;
  readonly stoppedEarlyDueToLeaseOrAbort: boolean;
}

export interface ArchiveExpiredEventsSummary {
  readonly scannedCount: number;
  readonly archivedCount: number;
  readonly batchesProcessed: number;
  readonly stoppedEarlyDueToLeaseOrAbort: boolean;
}

export class EventPeriodicJobsService {
  private readonly reminderBatchSize: number;
  private readonly archiveBatchSize: number;
  private readonly maxBatchesPerTick: number;
  private readonly logger?: AppLogger;

  constructor(
    private readonly maintenanceRepository: IEventMaintenanceRepository,
    private readonly unitOfWork: IUnitOfWork,
    private readonly outboxWriter: ITransactionalOutboxWriter,
    options: EventPeriodicJobsOptions = {},
  ) {
    this.reminderBatchSize = Math.max(1, Math.trunc(options.reminderBatchSize ?? DEFAULT_REMINDER_BATCH_SIZE));
    this.archiveBatchSize = Math.max(1, Math.trunc(options.archiveBatchSize ?? DEFAULT_ARCHIVE_BATCH_SIZE));
    this.maxBatchesPerTick = Math.max(1, Math.trunc(options.maxBatchesPerTick ?? DEFAULT_MAX_BATCHES_PER_TICK));
    this.logger = options.logger;
  }

  /**
   * Job A: Dispatches `-1 h` reminders (`MC-RN-080` / `FA-04`) for `CONFIRMADA` registrations on
   * `PUBLICADO` events within `(now, now + 1 h]`, omitting late registrations (`registeredAt > startTime - 1 h`)
   * and omitting Outbox emails when `user_profiles.email_reminders = false`.
   */
  async dispatchUpcomingEventReminders(
    context: PeriodicJobRunContext,
  ): Promise<DispatchRemindersSummary> {
    const now = context.now;
    const windowEnd = new Date(now.getTime() + EVENT_REMINDER_1H_WINDOW_MS);

    let claimedCount = 0;
    let inAppCreatedCount = 0;
    let emailOutboxCreatedCount = 0;
    let skippedByPreferenceCount = 0;
    let batchesProcessed = 0;
    let stoppedEarlyDueToLeaseOrAbort = false;

    for (let batch = 0; batch < this.maxBatchesPerTick; batch += 1) {
      if (context.signal.aborted) {
        stoppedEarlyDueToLeaseOrAbort = true;
        break;
      }

      if (batch > 0) {
        const leaseRenewed = await context.renewLease();
        if (!leaseRenewed) {
          stoppedEarlyDueToLeaseOrAbort = true;
          break;
        }
      }

      const batchOutcome = await this.unitOfWork.execute(async (tx) => {
        const claimed = await this.maintenanceRepository.claimDueReminderCandidatesTx(
          now,
          windowEnd,
          this.reminderBatchSize,
          tx,
        );
        if (claimed.length === 0) {
          return {
            claimed: 0,
            inAppInserted: 0,
            outboxInserted: 0,
            skippedByPreference: 0,
          };
        }

        const drafts = claimed.map((candidate) =>
          buildEventReminder1hDraft({
            registrationId: candidate.registrationId,
            eventId: candidate.eventId,
            eventTitle: candidate.eventTitle,
            startTime: candidate.startTime,
            endTime: candidate.endTime,
            specificLocation: candidate.specificLocation,
            modality: candidate.modality,
            userId: candidate.userId,
            userEmail: candidate.userEmail ?? undefined,
            emailReminders: candidate.emailReminders,
            cycleCount: candidate.cycleCount,
          }),
        );

        const inAppInserted = drafts.filter((draft) => draft.createInApp !== false).length;
        const outboxInserted = drafts.filter((draft) => draft.createOutbox !== false).length;
        const skippedByPreference = drafts.length - outboxInserted;
        await this.outboxWriter.enqueueBatch(tx, drafts);

        return {
          claimed: claimed.length,
          inAppInserted,
          outboxInserted,
          skippedByPreference,
        };
      });

      if (batchOutcome.claimed === 0) {
        break;
      }

      batchesProcessed += 1;
      claimedCount += batchOutcome.claimed;
      inAppCreatedCount += batchOutcome.inAppInserted;
      emailOutboxCreatedCount += batchOutcome.outboxInserted;
      skippedByPreferenceCount += batchOutcome.skippedByPreference;

      if (batchOutcome.claimed < this.reminderBatchSize) {
        break;
      }
    }

    this.logger?.info(
      {
        workerId: context.workerId,
        jobName: 'EVENT_REMINDER_1H',
        claimedCount,
        inAppCreatedCount,
        emailOutboxCreatedCount,
        skippedByPreferenceCount,
        batchesProcessed,
        stoppedEarlyDueToLeaseOrAbort,
        outcome: 'event_reminders_1h_completed',
      },
      'Completed -1 h event reminder dispatch batch cycle',
    );

    return {
      claimedCount,
      inAppCreatedCount,
      emailOutboxCreatedCount,
      skippedByPreferenceCount,
      batchesProcessed,
      stoppedEarlyDueToLeaseOrAbort,
    };
  }

  /**
   * Job B: Transitions `PUBLICADO -> ARCHIVADO` in bounded batches when `endTime + 7 days < now`,
   * enforcing domain state rules (`isFeatured = false`, `stateVersion++`).
   */
  async archiveExpiredPublishedEvents(
    context: PeriodicJobRunContext,
  ): Promise<ArchiveExpiredEventsSummary> {
    const now = context.now;
    let scannedCount = 0;
    let archivedCount = 0;
    let batchesProcessed = 0;
    let stoppedEarlyDueToLeaseOrAbort = false;

    for (let batch = 0; batch < this.maxBatchesPerTick; batch += 1) {
      if (context.signal.aborted) {
        stoppedEarlyDueToLeaseOrAbort = true;
        break;
      }

      if (batch > 0) {
        const leaseRenewed = await context.renewLease();
        if (!leaseRenewed) {
          stoppedEarlyDueToLeaseOrAbort = true;
          break;
        }
      }

      const result = await this.maintenanceRepository.archiveExpiredPublishedEventsBatch(
        now,
        this.archiveBatchSize,
      );

      if (result.scannedCount === 0) {
        break;
      }

      batchesProcessed += 1;
      scannedCount += result.scannedCount;
      archivedCount += result.archivedCount;

      if (result.scannedCount < this.archiveBatchSize) {
        break;
      }
    }

    this.logger?.info(
      {
        workerId: context.workerId,
        jobName: 'AUTO_ARCHIVE_EVENTS',
        scannedCount,
        archivedCount,
        batchesProcessed,
        stoppedEarlyDueToLeaseOrAbort,
        outcome: 'auto_archive_events_completed',
      },
      'Completed automatic +7 d event archival cycle',
    );

    return {
      scannedCount,
      archivedCount,
      batchesProcessed,
      stoppedEarlyDueToLeaseOrAbort,
    };
  }
}

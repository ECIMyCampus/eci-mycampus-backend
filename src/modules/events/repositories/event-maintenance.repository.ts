import type { TransactionContext } from '../../../shared/application/unit-of-work';

export interface DueReminderCandidate {
  readonly registrationId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly startTime: Date;
  readonly endTime: Date;
  readonly specificLocation: string;
  readonly modality: string;
  readonly userId: string;
  readonly userEmail: string | null;
  readonly emailReminders: boolean;
  readonly cycleCount: number;
}

export interface ArchiveExpiredEventsResult {
  readonly scannedCount: number;
  readonly archivedCount: number;
  readonly archivedEventIds: readonly string[];
}

export interface IEventMaintenanceRepository {
  /**
   * Claims up to `batchSize` eligible `CONFIRMADA` registrations inside the caller's
   * transaction (`FOR UPDATE OF r SKIP LOCKED`) and sets `reminder_sent_at = now`.
   */
  claimDueReminderCandidatesTx(
    now: Date,
    windowEnd: Date,
    batchSize: number,
    tx: TransactionContext,
  ): Promise<DueReminderCandidate[]>;

  /**
   * Transitions a bounded batch of `PUBLICADO` events past `endTime + 7 days < now`
   * to `ARCHIVADO` using `FOR UPDATE SKIP LOCKED` and domain invariants (`Event.archive`).
   */
  archiveExpiredPublishedEventsBatch(now: Date, batchSize: number): Promise<ArchiveExpiredEventsResult>;
}

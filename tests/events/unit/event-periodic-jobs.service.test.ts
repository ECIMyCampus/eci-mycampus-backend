import { describe, expect, it } from 'vitest';
import {
  EVENT_REMINDER_1H_WINDOW_MS,
  EventPeriodicJobsService,
  type DueReminderCandidate,
  type IEventMaintenanceRepository,
} from '../../../src/modules/events';
import {
  PeriodicJobRunnerService,
  type AcquireBackgroundJobLockParams,
  type AcquiredBackgroundJobLock,
  type IBackgroundJobLockRepository,
  type PeriodicJobRunContext,
  type ReleaseBackgroundJobLockParams,
} from '../../../src/modules/notifications';
import type {
  ITransactionalOutboxWriter,
  TransactionalNotificationDraft,
} from '../../../src/shared/application/outbox';
import type { IUnitOfWork, TransactionContext } from '../../../src/shared/application/unit-of-work';

const FAKE_TX = { __fakeTx: true } as unknown as TransactionContext;

class FakeUnitOfWork implements IUnitOfWork {
  async execute<T>(work: (tx: TransactionContext) => Promise<T>): Promise<T> {
    return work(FAKE_TX);
  }
}

class InMemoryOutboxWriterRecorder implements ITransactionalOutboxWriter {
  readonly drafts: TransactionalNotificationDraft[] = [];
  private readonly seenInAppKeys = new Set<string>();
  private readonly seenOutboxKeys = new Set<string>();

  async enqueue(tx: TransactionContext, draft: TransactionalNotificationDraft): Promise<void> {
    await this.enqueueBatch(tx, [draft]);
  }

  async enqueueBatch(
    _tx: TransactionContext,
    drafts: readonly TransactionalNotificationDraft[],
  ): Promise<void> {
    for (const draft of drafts) {
      this.drafts.push(draft);
      if (draft.createInApp !== false && !this.seenInAppKeys.has(draft.idempotencyKey)) {
        this.seenInAppKeys.add(draft.idempotencyKey);
      }
      if (draft.createOutbox !== false && !this.seenOutboxKeys.has(draft.idempotencyKey)) {
        this.seenOutboxKeys.add(draft.idempotencyKey);
      }
    }
  }

  async cancelPendingEventReminders(_tx: TransactionContext, _eventId: string): Promise<number> {
    return 0;
  }
}

interface StoredReminderRow extends DueReminderCandidate {
  status: 'CONFIRMADA' | 'CANCELADA';
  eventStatus: 'PUBLICADO' | 'ARCHIVADO' | 'BORRADOR' | 'CANCELADO';
  registeredAt: Date;
  reminderSentAt: Date | null;
}

class FakeMaintenanceRepo implements IEventMaintenanceRepository {
  readonly reminders: StoredReminderRow[] = [];
  readonly archiveCalls: Array<{ now: Date; batchSize: number }> = [];
  archiveBatchResponses: Array<{ scannedCount: number; archivedCount: number; archivedEventIds: string[] }> = [];

  async claimDueReminderCandidatesTx(
    now: Date,
    windowEnd: Date,
    batchSize: number,
  ): Promise<DueReminderCandidate[]> {
    const claimed: DueReminderCandidate[] = [];
    for (const row of this.reminders) {
      if (claimed.length >= batchSize) break;
      const inWindow =
        row.status === 'CONFIRMADA' &&
        row.reminderSentAt === null &&
        row.eventStatus === 'PUBLICADO' &&
        row.startTime.getTime() > now.getTime() &&
        row.startTime.getTime() <= windowEnd.getTime() &&
        row.registeredAt.getTime() <= row.startTime.getTime() - EVENT_REMINDER_1H_WINDOW_MS;

      if (inWindow) {
        row.reminderSentAt = now;
        claimed.push({
          registrationId: row.registrationId,
          eventId: row.eventId,
          eventTitle: row.eventTitle,
          startTime: row.startTime,
          endTime: row.endTime,
          specificLocation: row.specificLocation,
          modality: row.modality,
          userId: row.userId,
          userEmail: row.userEmail,
          emailReminders: row.emailReminders,
          cycleCount: row.cycleCount,
        });
      }
    }
    return claimed;
  }

  async archiveExpiredPublishedEventsBatch(now: Date, batchSize: number) {
    this.archiveCalls.push({ now, batchSize });
    return (
      this.archiveBatchResponses.shift() ?? {
        scannedCount: 0,
        archivedCount: 0,
        archivedEventIds: [],
      }
    );
  }
}

function buildContext(now: Date, overrides: Partial<PeriodicJobRunContext> = {}): PeriodicJobRunContext {
  return {
    workerId: 'worker-a',
    lockToken: 'lock-token-1',
    now,
    signal: overrides.signal ?? new AbortController().signal,
    stopSignal: overrides.stopSignal ?? new AbortController().signal,
    renewLease: overrides.renewLease ?? (async () => true),
  };
}

describe('EventPeriodicJobsService (PR-3.6)', () => {
  it('sends -1 h reminder within window, respects emailReminders=false, skips late/cancelled registrations, and is idempotent', async () => {
    const now = new Date('2026-12-20T14:00:00.000Z');
    const repo = new FakeMaintenanceRepo();
    const outboxWriter = new InMemoryOutboxWriterRecorder();
    const service = new EventPeriodicJobsService(repo, new FakeUnitOfWork(), outboxWriter, {
      reminderBatchSize: 10,
    });

    repo.reminders.push(
      // 1) Eligible with emailReminders=true (starts in 30 min, registered 3 h ago)
      {
        registrationId: 'reg-1',
        eventId: 'evt-1',
        eventTitle: 'Seminario IA Aplicada',
        startTime: new Date('2026-12-20T14:30:00.000Z'),
        endTime: new Date('2026-12-20T16:30:00.000Z'),
        specificLocation: 'Auditorio Fundadores',
        modality: 'PRESENCIAL',
        userId: 'user-1',
        userEmail: 'user1@escuelaing.edu.co',
        emailReminders: true,
        cycleCount: 1,
        status: 'CONFIRMADA',
        eventStatus: 'PUBLICADO',
        registeredAt: new Date('2026-12-20T11:30:00.000Z'),
        reminderSentAt: null,
      },
      // 2) Eligible with emailReminders=false (creates in-app, NO email outbox)
      {
        registrationId: 'reg-2',
        eventId: 'evt-1',
        eventTitle: 'Seminario IA Aplicada',
        startTime: new Date('2026-12-20T14:30:00.000Z'),
        endTime: new Date('2026-12-20T16:30:00.000Z'),
        specificLocation: 'Auditorio Fundadores',
        modality: 'PRESENCIAL',
        userId: 'user-2',
        userEmail: 'user2@escuelaing.edu.co',
        emailReminders: false,
        cycleCount: 1,
        status: 'CONFIRMADA',
        eventStatus: 'PUBLICADO',
        registeredAt: new Date('2026-12-20T11:00:00.000Z'),
        reminderSentAt: null,
      },
      // 3) Out of window (+61 min)
      {
        registrationId: 'reg-3',
        eventId: 'evt-2',
        eventTitle: 'Evento Futuro',
        startTime: new Date('2026-12-20T15:01:00.000Z'),
        endTime: new Date('2026-12-20T17:01:00.000Z'),
        specificLocation: 'Aula C-201',
        modality: 'VIRTUAL',
        userId: 'user-3',
        userEmail: 'user3@escuelaing.edu.co',
        emailReminders: true,
        cycleCount: 1,
        status: 'CONFIRMADA',
        eventStatus: 'PUBLICADO',
        registeredAt: new Date('2026-12-20T10:00:00.000Z'),
        reminderSentAt: null,
      },
      // 4) Late registration (< 1 h before startTime) -> FA-04 skipped
      {
        registrationId: 'reg-4',
        eventId: 'evt-1',
        eventTitle: 'Seminario IA Aplicada',
        startTime: new Date('2026-12-20T14:30:00.000Z'),
        endTime: new Date('2026-12-20T16:30:00.000Z'),
        specificLocation: 'Auditorio Fundadores',
        modality: 'PRESENCIAL',
        userId: 'user-4',
        userEmail: 'user4@escuelaing.edu.co',
        emailReminders: true,
        cycleCount: 1,
        status: 'CONFIRMADA',
        eventStatus: 'PUBLICADO',
        registeredAt: new Date('2026-12-20T13:45:00.000Z'),
        reminderSentAt: null,
      },
      // 5) CANCELADA registration -> skipped
      {
        registrationId: 'reg-5',
        eventId: 'evt-1',
        eventTitle: 'Seminario IA Aplicada',
        startTime: new Date('2026-12-20T14:30:00.000Z'),
        endTime: new Date('2026-12-20T16:30:00.000Z'),
        specificLocation: 'Auditorio Fundadores',
        modality: 'PRESENCIAL',
        userId: 'user-5',
        userEmail: 'user5@escuelaing.edu.co',
        emailReminders: true,
        cycleCount: 1,
        status: 'CANCELADA',
        eventStatus: 'PUBLICADO',
        registeredAt: new Date('2026-12-20T10:00:00.000Z'),
        reminderSentAt: null,
      },
    );

    const firstRun = await service.dispatchUpcomingEventReminders(buildContext(now));
    expect(firstRun).toEqual({
      claimedCount: 2,
      inAppCreatedCount: 2,
      emailOutboxCreatedCount: 1,
      skippedByPreferenceCount: 1,
      batchesProcessed: 1,
      stoppedEarlyDueToLeaseOrAbort: false,
      completed: true,
    });

    const draftEmail = outboxWriter.drafts.find((d) => d.recipientId === 'user-1');
    const draftNoEmail = outboxWriter.drafts.find((d) => d.recipientId === 'user-2');
    expect(draftEmail?.eventType).toBe('EVENT_REMINDER_1H');
    expect(draftEmail?.idempotencyKey).toBe('mc:v1:EVENT_REMINDER_1H:reg-1:user-1:c1');
    expect(draftEmail?.createOutbox).toBe(true);
    expect(draftNoEmail?.createOutbox).toBe(false);
    expect(draftNoEmail?.createInApp).toBe(true);

    // Immediate second execution: idempotent, zero duplicates
    const secondRun = await service.dispatchUpcomingEventReminders(buildContext(now));
    expect(secondRun.claimedCount).toBe(0);
    expect(secondRun.emailOutboxCreatedCount).toBe(0);
  });

  it('stops multi-batch archival or reminder processing when lease renewal fails', async () => {
    const now = new Date('2026-12-20T14:00:00.000Z');
    const repo = new FakeMaintenanceRepo();
    repo.archiveBatchResponses = [
      { scannedCount: 2, archivedCount: 2, archivedEventIds: ['e1', 'e2'] },
      { scannedCount: 1, archivedCount: 1, archivedEventIds: ['e3'] },
    ];
    const service = new EventPeriodicJobsService(repo, new FakeUnitOfWork(), new InMemoryOutboxWriterRecorder(), {
      archiveBatchSize: 2,
    });

    let renewAttempts = 0;
    const summary = await service.archiveExpiredPublishedEvents(
      buildContext(now, {
        renewLease: async () => {
          renewAttempts += 1;
          return false;
        },
      }),
    );

    expect(renewAttempts).toBe(1);
    expect(summary).toEqual({
      scannedCount: 2,
      archivedCount: 2,
      batchesProcessed: 1,
      stoppedEarlyDueToLeaseOrAbort: true,
      completed: false,
      interruptedReason: 'lease_lost',
    });
    expect(repo.archiveCalls).toHaveLength(1);
  });

  it('processes multiple +7-day archival batches until candidates are exhausted', async () => {
    const now = new Date('2026-12-20T14:00:00.000Z');
    const repo = new FakeMaintenanceRepo();
    repo.archiveBatchResponses = [
      { scannedCount: 2, archivedCount: 2, archivedEventIds: ['e1', 'e2'] },
      { scannedCount: 1, archivedCount: 1, archivedEventIds: ['e3'] },
    ];
    const service = new EventPeriodicJobsService(repo, new FakeUnitOfWork(), new InMemoryOutboxWriterRecorder(), {
      archiveBatchSize: 2,
    });

    const summary = await service.archiveExpiredPublishedEvents(buildContext(now));
    expect(summary).toEqual({
      scannedCount: 3,
      archivedCount: 3,
      batchesProcessed: 2,
      stoppedEarlyDueToLeaseOrAbort: false,
      completed: true,
    });
  });

  it('Scenario A: during shutdown propagates stopSignal, completes first active batch without aborting DB, skips second batch, and leaves lastRunAt unmarked', async () => {
    const now = new Date('2026-12-20T14:00:00.000Z');
    const repo = new FakeMaintenanceRepo();
    const outboxWriter = new InMemoryOutboxWriterRecorder();

    repo.reminders.push(
      {
        registrationId: 'reg-b1',
        eventId: 'evt-b1',
        eventTitle: 'Evento Lote 1',
        startTime: new Date('2026-12-20T14:30:00.000Z'),
        endTime: new Date('2026-12-20T16:30:00.000Z'),
        specificLocation: 'Sala 101',
        modality: 'PRESENCIAL',
        userId: 'user-b1',
        userEmail: 'b1@escuelaing.edu.co',
        emailReminders: true,
        cycleCount: 1,
        status: 'CONFIRMADA',
        eventStatus: 'PUBLICADO',
        registeredAt: new Date('2026-12-20T11:00:00.000Z'),
        reminderSentAt: null,
      },
      {
        registrationId: 'reg-b2',
        eventId: 'evt-b2',
        eventTitle: 'Evento Lote 2',
        startTime: new Date('2026-12-20T14:40:00.000Z'),
        endTime: new Date('2026-12-20T16:40:00.000Z'),
        specificLocation: 'Sala 102',
        modality: 'PRESENCIAL',
        userId: 'user-b2',
        userEmail: 'b2@escuelaing.edu.co',
        emailReminders: true,
        cycleCount: 1,
        status: 'CONFIRMADA',
        eventStatus: 'PUBLICADO',
        registeredAt: new Date('2026-12-20T11:00:00.000Z'),
        reminderSentAt: null,
      },
    );

    let claimCalls = 0;
    let firstBatchEnteredResolve!: () => void;
    const firstBatchEntered = new Promise<void>((res) => {
      firstBatchEnteredResolve = res;
    });
    let releaseFirstBatch!: () => void;
    const gateFirstBatch = new Promise<void>((res) => {
      releaseFirstBatch = res;
    });

    const origClaim = repo.claimDueReminderCandidatesTx.bind(repo);
    repo.claimDueReminderCandidatesTx = async (n, w, b) => {
      claimCalls += 1;
      const result = await origClaim(n, w, b);
      if (claimCalls === 1) {
        firstBatchEnteredResolve();
        await gateFirstBatch;
      }
      return result;
    };

    const service = new EventPeriodicJobsService(repo, new FakeUnitOfWork(), outboxWriter, {
      reminderBatchSize: 1,
    });

    const releaseCalls: ReleaseBackgroundJobLockParams[] = [];
    let lastRunAt: Date | null = null;
    const lockRepo: IBackgroundJobLockRepository = {
      async acquireLock(params: AcquireBackgroundJobLockParams): Promise<AcquiredBackgroundJobLock> {
        return {
          jobName: params.jobName,
          lockedBy: params.workerId,
          lockToken: 'tok-shut-1',
          lockedUntil: new Date(now.getTime() + params.leaseDurationMs),
          lastRunAt,
        };
      },
      async renewLock() {
        return true;
      },
      async releaseLock(params) {
        releaseCalls.push(params);
        if (params.markCompleted) {
          lastRunAt = now;
        }
        return true;
      },
    };

    const observedSignals: Array<{ signalAborted: boolean; stopSignalAborted: boolean }> = [];
    const runner = new PeriodicJobRunnerService(
      lockRepo,
      [
        {
          jobName: 'EVENT_REMINDER_1H',
          intervalMs: 60_000,
          leaseDurationMs: 30_000,
          async run(ctx) {
            const res = await service.dispatchUpcomingEventReminders(ctx);
            observedSignals.push({
              signalAborted: ctx.signal.aborted,
              stopSignalAborted: ctx.stopSignal.aborted,
            });
            return {
              processedCount: res.claimedCount,
              completed: res.completed,
              interruptedReason: res.interruptedReason,
            };
          },
        },
      ],
      { workerId: 'worker-shut', clock: () => now },
    );

    const stopController = new AbortController();
    const signalController = new AbortController();
    const runPromise = runner.runDueJobs({
      stopSignal: stopController.signal,
      signal: signalController.signal,
    });

    await firstBatchEntered;
    stopController.abort(new Error('Shutdown requested'));
    releaseFirstBatch();

    const summary = await runPromise;
    expect(observedSignals).toEqual([{ signalAborted: false, stopSignalAborted: true }]);
    expect(claimCalls).toBe(1);
    expect(outboxWriter.drafts.map((d) => d.recipientId)).toEqual(['user-b1']);
    expect(summary).toEqual({
      executed: 0,
      interrupted: 1,
      skippedLockBusy: 0,
      skippedNotDue: 0,
      failed: 0,
      results: [
        {
          jobName: 'EVENT_REMINDER_1H',
          status: 'interrupted',
          processedCount: 1,
          interruptedReason: 'aborted',
        },
      ],
    });
    expect(releaseCalls).toEqual([
      {
        jobName: 'EVENT_REMINDER_1H',
        workerId: 'worker-shut',
        lockToken: 'tok-shut-1',
        markCompleted: false,
      },
    ]);
    expect(lastRunAt).toBeNull();

    // Next cycle immediately picks up remaining batch (reg-b2) and completes
    const recovery = await runner.runDueJobs();
    expect(recovery.executed).toBe(1);
    expect(recovery.interrupted).toBe(0);
    expect(outboxWriter.drafts.map((d) => d.recipientId)).toEqual(['user-b1', 'user-b2']);
    expect(lastRunAt).toEqual(now);
  });
});

import { describe, expect, it } from 'vitest';
import {
  EVENT_REMINDER_1H_WINDOW_MS,
  EventPeriodicJobsService,
  type DueReminderCandidate,
  type IEventMaintenanceRepository,
} from '../../../src/modules/events';
import type { PeriodicJobRunContext } from '../../../src/modules/notifications';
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
    renewLease: overrides.renewLease ?? (async () => true),
  };
}

describe('EventPeriodicJobsService (PR-3.6)', () => {
  it('envía recordatorio -1 h dentro de ventana, respeta emailReminders=false, omite tardías/canceladas y es idempotente', async () => {
    const now = new Date('2026-12-20T14:00:00.000Z');
    const repo = new FakeMaintenanceRepo();
    const outboxWriter = new InMemoryOutboxWriterRecorder();
    const service = new EventPeriodicJobsService(repo, new FakeUnitOfWork(), outboxWriter, {
      reminderBatchSize: 10,
    });

    repo.reminders.push(
      // 1) Elegible con emailReminders=true (inicia en 30 min, inscrito hace 3 h)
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
      // 2) Elegible con emailReminders=false (crea in-app, NO crea outbox email)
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
      // 3) Fuera de ventana (+61 min)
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
      // 4) Inscripción tardía (< 1 h antes de startTime) -> FA-04 omitida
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
      // 5) Inscripción CANCELADA -> omitida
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
    });

    const draftEmail = outboxWriter.drafts.find((d) => d.recipientId === 'user-1');
    const draftNoEmail = outboxWriter.drafts.find((d) => d.recipientId === 'user-2');
    expect(draftEmail?.eventType).toBe('EVENT_REMINDER_1H');
    expect(draftEmail?.idempotencyKey).toBe('mc:v1:EVENT_REMINDER_1H:reg-1:user-1:c1');
    expect(draftEmail?.createOutbox).toBe(true);
    expect(draftNoEmail?.createOutbox).toBe(false);
    expect(draftNoEmail?.createInApp).toBe(true);

    // Segunda ejecución inmediata: idempotente, cero duplicados
    const secondRun = await service.dispatchUpcomingEventReminders(buildContext(now));
    expect(secondRun.claimedCount).toBe(0);
    expect(secondRun.emailOutboxCreatedCount).toBe(0);
  });

  it('detiene el procesamiento multi-lote de archivado o recordatorios si falla la renovación del lease', async () => {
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
    });
    expect(repo.archiveCalls).toHaveLength(1);
  });

  it('procesa múltiples lotes de archivado +7 días hasta vaciar candidatos', async () => {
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
    });
  });
});

import { describe, expect, it, beforeEach, vi } from 'vitest';
import { NotificationsServiceImpl } from '../../../src/modules/notifications/services/impl/notifications.service.impl';
import {
  OutboxProcessorService,
  type IOutboxEmailSender,
  type OutboxSendContext,
} from '../../../src/modules/notifications/services/outbox-processor.service';
import { OutboxDeliveryError, OutboxRetryPolicy } from '../../../src/modules/notifications/services/outbox-retry-policy';
import { DEFAULT_OUTBOX_LEASE_MS, type INotificationRepository } from '../../../src/modules/notifications/repositories/notification.repository';
import { InMemoryNotificationRepository } from '../support/fixtures';
import { ResourceNotFoundException } from '../../../src/shared/errors/app.exception';
import type { AppLogger } from '../../../src/shared/utils/logger';

function createDeferred(): { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('NotificationsService (Unit)', () => {
  let repository: InMemoryNotificationRepository;
  let service: NotificationsServiceImpl;

  beforeEach(() => {
    repository = new InMemoryNotificationRepository();
    service = new NotificationsServiceImpl(repository);
  });

  describe('getUserNotifications', () => {
    it('returns user notifications with unread count', async () => {
      await service.enqueueNotification({
        userId: 'u1',
        title: 'Bienvenido',
        message: 'Bienvenido a ECI MyCampus',
      });
      await service.enqueueNotification({
        userId: 'u1',
        title: 'Evento Mañana',
        message: 'Recuerda tu evento',
      });

      const summary = await service.getUserNotifications('u1');
      expect(summary.unreadCount).toBe(2);
      expect(summary.notifications).toHaveLength(2);
    });
  });

  describe('markAsRead y markAllAsRead', () => {
    it('marks a single notification as read', async () => {
      await service.enqueueNotification({
        userId: 'u1',
        title: 'Aviso',
        message: 'Aviso importante',
      });

      const list = await service.getUserNotifications('u1');
      const id = list.notifications[0].id;

      await service.markAsRead(id, 'u1');

      const updated = await service.getUserNotifications('u1');
      expect(updated.unreadCount).toBe(0);
      expect(updated.notifications[0].isRead).toBe(true);
      expect(updated.notifications[0].readAt).toBeDefined();
    });

    it('throws ResourceNotFoundException when the notification does not belong to the user', async () => {
      await service.enqueueNotification({
        userId: 'u1',
        title: 'Aviso',
        message: 'Aviso u1',
      });

      const list = await service.getUserNotifications('u1');
      const id = list.notifications[0].id;

      await expect(service.markAsRead(id, 'u2')).rejects.toThrow(ResourceNotFoundException);
    });

    it('marks all pending notifications as read', async () => {
      await service.enqueueNotification({ userId: 'u1', title: '1', message: 'm1' });
      await service.enqueueNotification({ userId: 'u1', title: '2', message: 'm2' });

      const res = await service.markAllAsRead('u1');
      expect(res.updatedCount).toBe(2);

      const summary = await service.getUserNotifications('u1');
      expect(summary.unreadCount).toBe(0);
    });
  });

  describe('OutboxProcessorService (RNF-DIS-01, RNF-RES-02)', () => {
    it('dispatches emails successfully and marks them as processed', async () => {
      const dispatched: string[] = [];
      const sender: IOutboxEmailSender = {
        send: async (to, subject, _body) => {
          dispatched.push(`${to}:${subject}`);
        },
      };

      const processor = new OutboxProcessorService(repository, sender);

      await service.enqueueNotification({
        userId: 'u1',
        email: 'estudiante@escuelaing.edu.co',
        title: 'Confirmación de Cupo',
        message: 'Tu cupo ha sido confirmado',
      });

      expect(repository.outbox).toHaveLength(1);

      const result = await processor.processPendingMessages();
      expect(result.processed).toBe(1);
      expect(result.failed).toBe(0);
      expect(dispatched).toContain('estudiante@escuelaing.edu.co:Confirmación de Cupo');
      expect(repository.outbox).toHaveLength(0); // Eliminado/procesado
    });

    it('handles external provider failures by incrementing retryCount without rolling back transaction (resilience)', async () => {
      const failingSender: IOutboxEmailSender = {
        send: async () => {
          throw new Error('Resend 500 Service Unavailable');
        },
      };

      const processor = new OutboxProcessorService(repository, failingSender);

      await service.enqueueNotification({
        userId: 'u1',
        email: 'estudiante@escuelaing.edu.co',
        title: 'Aviso',
        message: 'Mensaje',
      });

      const result = await processor.processPendingMessages();
      expect(result.processed).toBe(0);
      expect(result.failed).toBe(1);
      expect(repository.outbox[0].retryCount).toBe(1);
    });

    it('prevents sending or overwriting a recovered record to ENVIADO if cancelled or anonymized during batch', async () => {
      await service.enqueueNotification({
        userId: 'u-alive',
        email: 'activo@escuelaing.edu.co',
        title: 'Aviso Activo',
        message: 'Mensaje 1',
      });
      await service.enqueueNotification({
        userId: 'u-anon',
        email: 'anonimizado@mail.escuelaing.edu.co',
        title: 'Aviso Cancelado',
        message: 'Mensaje 2',
      });

      const sentTo: string[] = [];
      const sender: IOutboxEmailSender = {
        send: async (to) => {
          sentTo.push(to);
          if (to === 'activo@escuelaing.edu.co') {
            // Simulate concurrent anonymization committing before the worker reaches the 2nd pre-fetched message.
            const second = repository.outbox.find((m) => m.recipientId === 'u-anon')!;
            second.status = 'FALLIDO';
            second.destination = null;
          }
        },
      };

      const processor = new OutboxProcessorService(repository, sender);
      const res = await processor.processPendingMessages(10);

      expect(sentTo).toEqual(['activo@escuelaing.edu.co']);
      expect(res).toEqual({ processed: 1, failed: 0 });
      const remaining = repository.outbox.find((m) => m.recipientId === 'u-anon');
      expect(remaining?.status).toBe('FALLIDO');
      expect(remaining?.destination).toBeNull();
    });

    it('never marks an EMAIL record as ENVIADO without destination or configured sender', async () => {
      await repository.createOutboxMessage({
        recipientId: 'u-null-dest',
        channel: 'EMAIL',
        destination: null,
        subject: 'Sin destino',
        content: 'No debe marcarse como enviado',
      });

      const processorNoDest = new OutboxProcessorService(repository, { send: async () => {} });
      const resFiltered = await processorNoDest.processPendingMessages(10);
      expect(resFiltered).toEqual({ processed: 0, failed: 0 });
      expect(repository.outbox).toHaveLength(1);
      expect(repository.outbox[0].status).toBe('PENDIENTE');

      // Even if findPending and claim return an EMAIL record without destination, it is neither sent nor marked ENVIADO.
      repository.findPendingOutboxMessages = async () => [...repository.outbox];
      repository.claimOutboxMessageForDelivery = async (id) =>
        repository.outbox.find((m) => m.id === id) ?? null;

      const resForcedNull = await processorNoDest.processPendingMessages(10);
      expect(resForcedNull).toEqual({ processed: 0, failed: 0 });
      expect(repository.outbox[0].status).toBe('PENDIENTE');
      expect(repository.outbox[0].retryCount).toBe(0);

      const repoNoSender = new InMemoryNotificationRepository();
      await repoNoSender.createOutboxMessage({
        recipientId: 'u-no-sender',
        channel: 'EMAIL',
        destination: 'persona@escuelaing.edu.co',
        subject: 'Sin emailSender',
        content: 'Debe fallar sin silent ENVIADO',
      });
      const processorNoSender = new OutboxProcessorService(repoNoSender);
      const resNoSender = await processorNoSender.processPendingMessages(10);
      expect(resNoSender).toEqual({ processed: 0, failed: 1 });
      expect(repoNoSender.outbox[0].retryCount).toBe(1);
    });

    it('reproduces the post-claim/pre-send window after anonymization: never recovers sanitized PII, never reverts FALLIDO, and never reports processed/failed=1', async () => {
      // Caso 1: emailSender.send completa después de confirmarse la anonimización
      await service.enqueueNotification({
        userId: 'u-post-claim-ok',
        email: 'postclaim.ok@mail.escuelaing.edu.co',
        title: 'Aviso post-claim',
        message: 'Contenido sensible post-claim',
      });
      const msgOkId = repository.outbox[0].id;
      const origClaim = repository.claimOutboxMessageForDelivery.bind(repository);
      let secondLookupAfterAnon: unknown = 'not-checked';

      repository.claimOutboxMessageForDelivery = async (id, expectedClaimToken) => {
        const claimed = await origClaim(id, expectedClaimToken);
        if (claimed && id === msgOkId) {
          // Simulates anonymizeUserByAdmin commit right after closing claim TX and before calling emailSender.send.
          const row = repository.outbox.find((m) => m.id === id)!;
          row.status = 'FALLIDO';
          row.destination = null;
          row.lockedUntil = null;
          row.claimToken = null;
          row.content = '[suprimido]';
          secondLookupAfterAnon = await origClaim(id, expectedClaimToken);
        }
        return claimed;
      };

      const sentCalls: string[] = [];
      const processorOk = new OutboxProcessorService(repository, {
        send: async (to) => {
          sentCalls.push(to);
        },
      });
      const outcomeOk = await processorOk.processPendingMessages(10);

      expect(secondLookupAfterAnon).toBeNull();
      expect(await origClaim(msgOkId)).toBeNull();
      // The snapshot already claimed in RAM prior to commit still calls send(); DB keeps FALLIDO and outcome=0.
      expect(sentCalls).toEqual(['postclaim.ok@mail.escuelaing.edu.co']);
      expect(outcomeOk).toEqual({ processed: 0, failed: 0 });
      expect(repository.outbox[0]).toMatchObject({
        id: msgOkId,
        status: 'FALLIDO',
        destination: null,
        content: '[suprimido]',
      });

      // Case 2: emailSender.send fails in that same window -> markOutboxFailed returns false and does not increment retryCount
      const repoErr = new InMemoryNotificationRepository();
      await repoErr.createOutboxMessage({
        recipientId: 'u-post-claim-err',
        destination: 'postclaim.err@mail.escuelaing.edu.co',
        subject: 'Aviso fallo post-claim',
        content: 'Contenido sensible fallo',
      });
      const msgErrId = repoErr.outbox[0].id;
      const origErrClaim = repoErr.claimOutboxMessageForDelivery.bind(repoErr);
      repoErr.claimOutboxMessageForDelivery = async (id, expectedClaimToken) => {
        const claimed = await origErrClaim(id, expectedClaimToken);
        if (claimed && id === msgErrId) {
          const row = repoErr.outbox.find((m) => m.id === id)!;
          row.status = 'FALLIDO';
          row.destination = null;
          row.lockedUntil = null;
          row.claimToken = null;
        }
        return claimed;
      };
      const processorErr = new OutboxProcessorService(repoErr, {
        send: async () => {
          throw new Error('SMTP 550 timeout');
        },
      });
      const outcomeErr = await processorErr.processPendingMessages(10);
      expect(outcomeErr).toEqual({ processed: 0, failed: 0 });
      expect(repoErr.outbox[0]).toMatchObject({
        id: msgErrId,
        status: 'FALLIDO',
        destination: null,
        retryCount: 0,
      });
    });

    it('recovers EN_PROCESO messages after lease expiry, avoids duplicate sends across workers, enforces claimToken fencing, and never recovers terminal FALLIDO', async () => {
      let currentNow = new Date('2026-12-09T12:00:00.000Z');
      const leaseRepo = new InMemoryNotificationRepository({
        leaseDurationMs: 30_000,
        clock: () => currentNow,
      });
      await leaseRepo.createOutboxMessage({
        recipientId: 'u-lease-1',
        destination: 'lease@escuelaing.edu.co',
        subject: 'Recuperación de lease',
        content: 'Debe recuperarse si cae el worker 1',
      });

      // 1. Worker 1 claims the message (EN_PROCESO + claimToken T1) and crashes before sending.
      const w1Batch = await leaseRepo.findPendingOutboxMessages(10);
      expect(w1Batch).toHaveLength(1);
      const token1 = w1Batch[0].claimToken!;
      expect(token1).toBeTruthy();

      // 2. While the lease remains active (< 30s), Worker 2 cannot claim or steal the message.
      currentNow = new Date('2026-12-09T12:00:20.000Z');
      expect(await leaseRepo.findPendingOutboxMessages(10)).toEqual([]);
      expect(await leaseRepo.claimOutboxMessageForDelivery(w1Batch[0].id)).toBeNull();

      // 3. Upon lease expiry (>= 30s), findPending does not steal EN_PROCESO; sweeper recovers with retryCount=1 and backoff.
      currentNow = new Date('2026-12-09T12:00:31.000Z');
      expect(await leaseRepo.findPendingOutboxMessages(10)).toEqual([]);

      const recovered = await leaseRepo.recoverExpiredOutboxLeases({
        retryPolicy: new OutboxRetryPolicy({ random: () => 0 }),
      });
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toMatchObject({ id: w1Batch[0].id, status: 'PENDIENTE', retryCount: 1 });
      expect(leaseRepo.outbox[0].lockedBy).toBeNull();
      expect(leaseRepo.outbox[0].claimToken).toBeNull();
      expect(leaseRepo.outbox[0].nextRetryAt?.toISOString()).toBe('2026-12-09T12:01:31.000Z');

      // Before nextRetryAt (+30s < +60s) it cannot be claimed; after advancing past nextRetryAt, Worker 2 claims with token2.
      currentNow = new Date('2026-12-09T12:01:00.000Z');
      expect(await leaseRepo.findPendingOutboxMessages(10)).toEqual([]);

      currentNow = new Date('2026-12-09T12:01:31.000Z');
      const w2Batch = await leaseRepo.findPendingOutboxMessages(10, 'worker-2');
      expect(w2Batch).toHaveLength(1);
      const token2 = w2Batch[0].claimToken!;
      expect(token2).not.toBe(token1);
      expect(w2Batch[0].lockedBy).toBe('worker-2');

      // 4. Stale Worker 1 (with token1) attempts to validate or close and is rejected by strict fencing.
      expect(await leaseRepo.claimOutboxMessageForDelivery(w1Batch[0].id, token1, leaseRepo.workerId)).toBeNull();
      expect(await leaseRepo.markOutboxProcessed(w1Batch[0].id, token1, leaseRepo.workerId)).toBe(false);
      expect(await leaseRepo.markOutboxFailed(w1Batch[0].id, 'stale failure', { claimToken: token1, workerId: leaseRepo.workerId })).toBe(false);
      expect(leaseRepo.outbox[0].status).toBe('EN_PROCESO');
      expect(leaseRepo.outbox[0].retryCount).toBe(1);

      // Worker 2 (with token2) validates, sends, and closes successfully.
      const claimedW2 = await leaseRepo.claimOutboxMessageForDelivery(w1Batch[0].id, token2, 'worker-2');
      expect(claimedW2?.claimToken).toBe(token2);
      expect(await leaseRepo.markOutboxProcessed(w1Batch[0].id, token2, 'worker-2')).toBe(true);
      expect(leaseRepo.outbox).toHaveLength(0);

      // 5. A terminal FALLIDO message (retryCount >= maxRetries) is never recovered even with expired lockedUntil.
      await leaseRepo.createOutboxMessage({
        recipientId: 'u-dead-letter',
        destination: 'dlq@escuelaing.edu.co',
        subject: 'DLQ definitivo',
        content: 'No debe reintentarse',
      });
      leaseRepo.outbox[0].status = 'FALLIDO';
      leaseRepo.outbox[0].retryCount = 5;
      leaseRepo.outbox[0].lockedUntil = new Date('2026-12-09T11:00:00.000Z');
      expect(await leaseRepo.recoverExpiredOutboxLeases()).toEqual([]);
      expect(await leaseRepo.findPendingOutboxMessages(10)).toEqual([]);
      expect(await leaseRepo.claimOutboxMessageForDelivery(leaseRepo.outbox[0].id)).toBeNull();
    });

    it('reproduces slow race (>30s): both external deliveries run in parallel (at-least-once) and fencing blocks Worker A overwrite', async () => {
      let nowMs = Date.parse('2026-12-09T18:00:00.000Z');
      const sharedRepo = new InMemoryNotificationRepository({
        leaseDurationMs: DEFAULT_OUTBOX_LEASE_MS,
        clock: () => new Date(nowMs),
      });
      await sharedRepo.createOutboxMessage({
        recipientId: 'u-slow-race',
        destination: 'slow.race@mail.escuelaing.edu.co',
        subject: 'Confirmación lenta',
        content: 'Validar envíos simultáneos y fencing tras >30s',
      });
      const targetId = sharedRepo.outbox[0].id;

      const claimedTokens: { workerA?: string; workerB?: string } = {};
      const spyRepo = (workerKey: 'workerA' | 'workerB'): INotificationRepository => ({
        findUserNotifications: (uId) => sharedRepo.findUserNotifications(uId),
        countUnread: (uId) => sharedRepo.countUnread(uId),
        markAsRead: (nId, uId) => sharedRepo.markAsRead(nId, uId),
        markAllAsRead: (uId) => sharedRepo.markAllAsRead(uId),
        createInAppNotification: (d) => sharedRepo.createInAppNotification(d),
        createOutboxMessage: (d) => sharedRepo.createOutboxMessage(d),
        findPendingOutboxMessages: async (limit, wId = workerKey) => {
          const rows = await sharedRepo.findPendingOutboxMessages(limit, wId);
          if (rows[0]?.claimToken) {
            claimedTokens[workerKey] = rows[0].claimToken;
          }
          return rows;
        },
        claimOutboxMessageForDelivery: (id, expectedToken, wId = workerKey) =>
          sharedRepo.claimOutboxMessageForDelivery(id, expectedToken, wId),
        markOutboxProcessed: (id, claimToken, wId = workerKey) =>
          sharedRepo.markOutboxProcessed(id, claimToken, wId),
        markOutboxFailed: (id, err, opts) =>
          sharedRepo.markOutboxFailed(
            id,
            err,
            typeof opts === 'string' ? { claimToken: opts, workerId: workerKey } : { ...opts, workerId: opts?.workerId ?? workerKey },
          ),
      });

      const sendStartedA = createDeferred();
      const sendStartedB = createDeferred();
      const releaseSendA = createDeferred();
      const releaseSendB = createDeferred();
      const timeline: string[] = [];
      let activeExternalSends = 0;
      let maxConcurrentExternalSends = 0;

      const workerA = new OutboxProcessorService(
        spyRepo('workerA'),
        {
          send: async (to) => {
            activeExternalSends++;
            maxConcurrentExternalSends = Math.max(maxConcurrentExternalSends, activeExternalSends);
            timeline.push(`A:start:${to}`);
            sendStartedA.resolve();
            try {
              await releaseSendA.promise;
              timeline.push(`A:resolved:${to}`);
            } finally {
              activeExternalSends--;
            }
          },
        },
        { workerId: 'workerA', retryPolicy: new OutboxRetryPolicy({ random: () => 0 }) },
      );
      const workerB = new OutboxProcessorService(
        spyRepo('workerB'),
        {
          send: async (to) => {
            activeExternalSends++;
            maxConcurrentExternalSends = Math.max(maxConcurrentExternalSends, activeExternalSends);
            timeline.push(`B:start:${to}`);
            sendStartedB.resolve();
            try {
              await releaseSendB.promise;
              timeline.push(`B:resolved:${to}`);
            } finally {
              activeExternalSends--;
            }
          },
        },
        { workerId: 'workerB', retryPolicy: new OutboxRetryPolicy({ random: () => 0 }) },
      );

      // 1-2. Worker A claims (tokenA, lockedBy=workerA) and starts slow delivery to external provider.
      const runA = workerA.processPendingMessages(10);
      await sendStartedA.promise;
      expect(claimedTokens.workerA).toBeTruthy();
      expect(sharedRepo.outbox[0]).toMatchObject({
        id: targetId,
        status: 'EN_PROCESO',
        lockedBy: 'workerA',
        claimToken: claimedTokens.workerA,
      });

      // 3. Controlled clock exceeds 30s lease -> sweeper recovers with retryCount=1 and backoff (~60s).
      nowMs += DEFAULT_OUTBOX_LEASE_MS + 1_000;
      await sharedRepo.recoverExpiredOutboxLeases({
        retryPolicy: new OutboxRetryPolicy({ random: () => 0 }),
      });
      nowMs += 60_000;

      // 4-5. Worker B claims with new claim_token and lockedBy=workerB and starts second delivery in parallel.
      const runB = workerB.processPendingMessages(10);
      await sendStartedB.promise;
      expect(claimedTokens.workerB).toBeTruthy();
      expect(claimedTokens.workerB).not.toBe(claimedTokens.workerA);
      expect(maxConcurrentExternalSends).toBe(2);
      expect(activeExternalSends).toBe(2);

      // 6. Worker A finishes while Worker B is still sending: fencing rejects markOutboxProcessed(tokenA, workerA) and preserves tokenB.
      releaseSendA.resolve();
      const resultA = await runA;
      expect(resultA).toEqual({ processed: 0, failed: 0 });
      expect(sharedRepo.outbox[0]).toMatchObject({
        id: targetId,
        status: 'EN_PROCESO',
        lockedBy: 'workerB',
        claimToken: claimedTokens.workerB,
        retryCount: 1,
      });

      // Worker B finishes afterward: closes cleanly the only valid state without orphan claims.
      releaseSendB.resolve();
      const resultB = await runB;
      expect(resultB).toEqual({ processed: 1, failed: 0 });
      expect(sharedRepo.outbox).toHaveLength(0);
      expect(timeline).toEqual([
        'A:start:slow.race@mail.escuelaing.edu.co',
        'B:start:slow.race@mail.escuelaing.edu.co',
        'A:resolved:slow.race@mail.escuelaing.edu.co',
        'B:resolved:slow.race@mail.escuelaing.edu.co',
      ]);
    });

    it('rejects stale errors from Worker A after Worker B completes and applies explicit retry on active ambiguous external outcomes', async () => {
      let nowMs = Date.parse('2026-12-09T18:10:00.000Z');
      const retryRepo = new InMemoryNotificationRepository({
        leaseDurationMs: DEFAULT_OUTBOX_LEASE_MS,
        clock: () => new Date(nowMs),
      });
      await retryRepo.createOutboxMessage({
        recipientId: 'u-ambiguous',
        destination: 'ambiguous@mail.escuelaing.edu.co',
        subject: 'Resultado externo ambiguo',
        content: 'Debe reintentar explícitamente o caer a FALLIDO al agotar reintentos',
      });

      // Case A: active claim fails on ambiguous timeout -> explicit retry (PENDIENTE + retryCount=1 + nextRetryAt)
      const activeFailProcessor = new OutboxProcessorService(
        retryRepo,
        {
          send: async () => {
            throw new Error('Provider 504 Gateway Timeout (delivery outcome unknown)');
          },
        },
        { retryPolicy: new OutboxRetryPolicy({ random: () => 0 }) },
      );
      expect(await activeFailProcessor.processPendingMessages(10)).toEqual({ processed: 0, failed: 1 });
      expect(retryRepo.outbox[0]).toMatchObject({
        status: 'PENDIENTE',
        retryCount: 1,
        lockedBy: null,
        claimToken: null,
        lockedUntil: null,
        lastError: 'Provider 504 Gateway Timeout (delivery outcome unknown)',
      });
      expect(retryRepo.outbox[0].nextRetryAt?.getTime()).toBe(nowMs + 60_000);

      // Before nextRetryAt it is not retried; after advancing +60s the retry starts.
      expect(await retryRepo.findPendingOutboxMessages(10)).toEqual([]);
      nowMs += 60_000;

      // Case B: on retry, Worker A hangs again >30s, sweeper recovers, Worker B sends (ENVIADO),
      // and then Worker A rejects with stale timeout -> fencing prevents re-queueing or altering ENVIADO state.
      const startedA = createDeferred();
      const releaseA = createDeferred();
      const workerSlowA = new OutboxProcessorService(
        retryRepo,
        {
          send: async () => {
            startedA.resolve();
            await releaseA.promise;
          },
        },
        { workerId: 'worker-slow-a', retryPolicy: new OutboxRetryPolicy({ random: () => 0 }) },
      );
      const workerFastB = new OutboxProcessorService(
        retryRepo,
        {
          send: async () => {},
        },
        { workerId: 'worker-fast-b', retryPolicy: new OutboxRetryPolicy({ random: () => 0 }) },
      );

      const pendingA = workerSlowA.processPendingMessages(10);
      await startedA.promise;
      nowMs += DEFAULT_OUTBOX_LEASE_MS + 1_000;
      await retryRepo.recoverExpiredOutboxLeases({
        retryPolicy: new OutboxRetryPolicy({ random: () => 0 }),
      });
      nowMs += 120_000;

      expect(await workerFastB.processPendingMessages(10)).toEqual({ processed: 1, failed: 0 });
      expect(retryRepo.outbox).toHaveLength(0);

      releaseA.reject(new Error('Late socket hang up after Worker B already delivered'));
      expect(await pendingA).toEqual({ processed: 0, failed: 0 });
      expect(retryRepo.outbox).toHaveLength(0);
    });

    it('applies fail-closed policy if renewOutboxLeases fails: cuts queued items and protects in-flight HTTP', async () => {
      const repo = new InMemoryNotificationRepository({ workerId: 'worker-hb' });
      for (let i = 1; i <= 4; i++) {
        await repo.createOutboxMessage({
          recipientId: `u-hb-${i}`,
          destination: `hb${i}@escuelaing.edu.co`,
          eventType: 'EVENT_CANCELLED',
          idempotencyKey: `mc:v1:EVENT_CANCELLED:ev-1:u-hb-${i}:sv2`,
          subject: `Aviso ${i}`,
          content: `Contenido confidencial ${i}`,
        });
      }

      const send1Started = createDeferred();
      const send2Started = createDeferred();
      const releaseInFlight = createDeferred();
      const dispatchedIds: string[] = [];

      repo.renewOutboxLeases = async () => {
        throw new Error('PostgreSQL connection terminated unexpectedly');
      };

      const logs: Array<{ level: string; obj: object; msg?: string }> = [];
      const logger: AppLogger = {
        info: (obj, msg) => logs.push({ level: 'info', obj, msg }),
        warn: (obj, msg) => logs.push({ level: 'warn', obj, msg }),
        error: (obj, msg) => logs.push({ level: 'error', obj, msg }),
      };

      const processor = new OutboxProcessorService(
        repo,
        {
          send: async (_to, _subject, _body, ctx?: OutboxSendContext) => {
            dispatchedIds.push(ctx?.outboxId ?? '');
            if (dispatchedIds.length === 1) send1Started.resolve();
            if (dispatchedIds.length === 2) send2Started.resolve();
            await releaseInFlight.promise;
          },
        },
        {
          workerId: 'worker-hb',
          concurrency: 2,
          heartbeatIntervalMs: 15,
          logger,
        },
      );

      const cyclePromise = processor.runCycle(10);
      await Promise.all([send1Started.promise, send2Started.promise]);

      // Wait for failed heartbeat to fire (15 ms) while 1 and 2 are still in flight.
      await new Promise((r) => setTimeout(r, 40));
      releaseInFlight.resolve();

      const result = await cyclePromise;
      expect(result.abortedByHeartbeat).toBe(true);
      expect(result.processed).toBe(2);
      expect(dispatchedIds).toHaveLength(2);
      // Items 3 and 4 remain untouched in EN_PROCESO to be recovered by sweeper after lease expiry.
      expect(repo.outbox).toHaveLength(2);
      expect(repo.outbox.every((item) => item.status === 'EN_PROCESO')).toBe(true);
      expect(logs.some((entry) => (entry.obj as { outcome?: string }).outcome === 'batch_aborted_heartbeat_failed')).toBe(true);
    });

    it('routes permanent failure directly to FALLIDO, propagates metadata, and never leaks PII in logs or lastError', async () => {
      const repo = new InMemoryNotificationRepository({ workerId: 'worker-pii' });
      await repo.createOutboxMessage({
        recipientId: 'u-perm',
        destination: 'estudiante.secreto@mail.escuelaing.edu.co',
        eventType: 'EMAIL_VERIFICATION',
        idempotencyKey: 'mc:v1:EMAIL_VERIFICATION:u-perm:u-perm:register',
        subject: 'Verifica tu correo',
        content: 'Tu código confidencial es ABC-999-SECRET',
      });
      await repo.createOutboxMessage({
        recipientId: 'u-ok',
        destination: 'otro.usuario@mail.escuelaing.edu.co',
        eventType: 'EVENT_APPROVED',
        idempotencyKey: 'mc:v1:EVENT_APPROVED:ev-9:u-ok:sv2',
        subject: 'Evento aprobado',
        content: 'Tu evento fue publicado',
      });
      repo.outbox[1].traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

      const capturedContexts: OutboxSendContext[] = [];
      const logs: Array<{ level: string; obj: object; msg?: string }> = [];
      const logger: AppLogger = {
        info: (obj, msg) => logs.push({ level: 'info', obj, msg }),
        warn: (obj, msg) => logs.push({ level: 'warn', obj, msg }),
        error: (obj, msg) => logs.push({ level: 'error', obj, msg }),
      };

      const processor = new OutboxProcessorService(
        repo,
        {
          send: async (_to, _subject, _body, ctx) => {
            if (ctx) capturedContexts.push(ctx);
            if (ctx?.outboxId === 'outbox-1') {
              throw new OutboxDeliveryError(
                'Invalid recipient estudiante.secreto@mail.escuelaing.edu.co with Bearer secret_jwt_value',
                { transient: false, code: 'RESEND_HTTP_422', statusCode: 422 },
              );
            }
          },
        },
        { workerId: 'worker-pii', logger },
      );

      const res = await processor.processPendingMessages(10);
      expect(res).toEqual({ processed: 1, failed: 1 });
      expect(capturedContexts).toHaveLength(2);
      expect(capturedContexts[1]).toMatchObject({
        outboxId: 'outbox-2',
        eventType: 'EVENT_APPROVED',
        idempotencyKey: 'mc:v1:EVENT_APPROVED:ev-9:u-ok:sv2',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      });
      expect(capturedContexts[1].signal).toBeInstanceOf(AbortSignal);

      // Permanent failure -> directly to FALLIDO with retryCount = 1 without waiting 5 retries, and sanitized error.
      expect(repo.outbox[0]).toMatchObject({
        id: 'outbox-1',
        status: 'FALLIDO',
        retryCount: 1,
        nextRetryAt: null,
      });
      expect(repo.outbox[0].lastError).not.toContain('estudiante.secreto@mail.escuelaing.edu.co');
      expect(repo.outbox[0].lastError).not.toContain('secret_jwt_value');
      expect(repo.outbox[0].lastError).toContain('[redacted-email]');

      const serializedLogs = JSON.stringify(logs);
      expect(serializedLogs).not.toContain('estudiante.secreto@mail.escuelaing.edu.co');
      expect(serializedLogs).not.toContain('otro.usuario@mail.escuelaing.edu.co');
      expect(serializedLogs).not.toContain('ABC-999-SECRET');
      expect(serializedLogs).not.toContain('secret_jwt_value');
      expect(serializedLogs).toContain('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    });

    it('rejects markOutboxProcessed and markOutboxFailed once lease expired even if sweeper has not run yet', async () => {
      let nowMs = Date.parse('2026-12-10T10:00:00.000Z');
      const repo = new InMemoryNotificationRepository({
        leaseDurationMs: DEFAULT_OUTBOX_LEASE_MS,
        clock: () => new Date(nowMs),
        workerId: 'worker-expiry-fence',
      });
      await repo.createOutboxMessage({
        recipientId: 'u-exp-1',
        destination: 'exp1@escuelaing.edu.co',
        subject: 'Exp 1',
        content: 'Lease test 1',
      });
      await repo.createOutboxMessage({
        recipientId: 'u-exp-2',
        destination: 'exp2@escuelaing.edu.co',
        subject: 'Exp 2',
        content: 'Lease test 2',
      });

      const claimed = await repo.findPendingOutboxMessages(10);
      expect(claimed).toHaveLength(2);
      const [msgOk, msgExpired] = claimed;

      // Active lease: allows update (markOutboxProcessed) and rejects wrong token/worker.
      expect(await repo.markOutboxProcessed(msgOk.id, 'wrong-token')).toBe(false);
      expect(await repo.markOutboxProcessed(msgOk.id, msgOk.claimToken!, 'other-worker')).toBe(false);
      expect(await repo.markOutboxProcessed(msgOk.id, msgOk.claimToken!)).toBe(true);

      // Advance clock past exact lease expiry (> 30s) WITHOUT having executed sweeper.
      nowMs += DEFAULT_OUTBOX_LEASE_MS;
      expect(await repo.markOutboxProcessed(msgExpired.id, msgExpired.claimToken!)).toBe(false);
      expect(
        await repo.markOutboxFailed(msgExpired.id, 'Late timeout on expired lease', {
          claimToken: msgExpired.claimToken!,
          delayMs: 60_000,
        }),
      ).toBe(false);
      expect(repo.outbox[0]).toMatchObject({
        id: msgExpired.id,
        status: 'EN_PROCESO',
        retryCount: 0,
        claimToken: msgExpired.claimToken,
      });

      // Anonymized user also blocked.
      repo.blockedRecipientIds.add('u-exp-2');
      nowMs -= DEFAULT_OUTBOX_LEASE_MS - 1_000;
      expect(await repo.markOutboxProcessed(msgExpired.id, msgExpired.claimToken!)).toBe(false);
    });

    it('PR-3.5: removes silent ENVIADO path on unsupported channels (marks permanent FALLIDO)', async () => {
      const repo = new InMemoryNotificationRepository({ workerId: 'worker-unsupported-ch' });
      await repo.createOutboxMessage({
        recipientId: 'u-ch',
        channel: 'IN_APP',
        destination: null,
        subject: 'Canal no enviador',
        content: 'No debe marcarse ENVIADO',
      });
      await repo.createOutboxMessage({
        recipientId: 'u-sms',
        channel: 'SMS',
        destination: '+573001112233',
        subject: 'SMS no implementado',
        content: 'Tampoco debe marcarse ENVIADO',
      });

      const sendMock = vi.fn(async () => {});
      const processor = new OutboxProcessorService(repo, { send: sendMock }, { workerId: 'worker-unsupported-ch' });
      const res = await processor.processPendingMessages(10);

      expect(sendMock).not.toHaveBeenCalled();
      expect(res).toEqual({ processed: 0, failed: 2 });
      expect(repo.outbox).toHaveLength(2);
      expect(repo.outbox.every((item) => item.status === 'FALLIDO' && item.retryCount === 1)).toBe(true);
      expect(repo.outbox.every((item) => item.lastError?.includes('Unsupported notification outbox channel'))).toBe(true);
    });
  });
});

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
    it('retorna notificaciones del usuario con conteo de no leídas', async () => {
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
    it('marca una notificación individual como leída', async () => {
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

    it('lanza ResourceNotFoundException si la notificación no pertenece al usuario', async () => {
      await service.enqueueNotification({
        userId: 'u1',
        title: 'Aviso',
        message: 'Aviso u1',
      });

      const list = await service.getUserNotifications('u1');
      const id = list.notifications[0].id;

      await expect(service.markAsRead(id, 'u2')).rejects.toThrow(ResourceNotFoundException);
    });

    it('marca todas las notificaciones pendientes como leídas', async () => {
      await service.enqueueNotification({ userId: 'u1', title: '1', message: 'm1' });
      await service.enqueueNotification({ userId: 'u1', title: '2', message: 'm2' });

      const res = await service.markAllAsRead('u1');
      expect(res.updatedCount).toBe(2);

      const summary = await service.getUserNotifications('u1');
      expect(summary.unreadCount).toBe(0);
    });
  });

  describe('OutboxProcessorService (RNF-DIS-01, RNF-RES-02)', () => {
    it('despacha correos exitosamente y los marca como procesados', async () => {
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

    it('maneja fallos en proveedor externo incrementando retryCount sin revertir transacción (resiliencia)', async () => {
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

    it('impide enviar o sobrescribir a ENVIADO un registro ya recuperado si fue cancelado o anonimizado durante el lote', async () => {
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

    it('nunca marca ENVIADO un registro EMAIL sin destination ni sin remitente SMTP configurado', async () => {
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

      // Incluso si findPending y claim devolvieran un registro EMAIL sin destination, no se envía ni se marca ENVIADO.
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

    it('reproduce la ventana post-claim/pre-send tras anonimización: no recupera PII saneada ni revierte FALLIDO ni reporta processed/failed=1', async () => {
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
          // Simula commit de anonymizeUserByAdmin justo después de cerrar la TX de claim y antes de emailSender.send.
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
      // El snapshot ya reclamado en RAM antes del commit sí alcanza a invocar send(); BD conserva FALLIDO y outcome=0.
      expect(sentCalls).toEqual(['postclaim.ok@mail.escuelaing.edu.co']);
      expect(outcomeOk).toEqual({ processed: 0, failed: 0 });
      expect(repository.outbox[0]).toMatchObject({
        id: msgOkId,
        status: 'FALLIDO',
        destination: null,
        content: '[suprimido]',
      });

      // Caso 2: emailSender.send falla en esa misma ventana -> markOutboxFailed retorna false y no incrementa retryCount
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

    it('recupera mensajes EN_PROCESO tras vencer el lease, evita doble envío entre workers, aplica fencing por claimToken y nunca recupera FALLIDO definitivo', async () => {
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

      // 1. Worker 1 reclama el mensaje (EN_PROCESO + claimToken T1) y cae antes de enviar.
      const w1Batch = await leaseRepo.findPendingOutboxMessages(10);
      expect(w1Batch).toHaveLength(1);
      const token1 = w1Batch[0].claimToken!;
      expect(token1).toBeTruthy();

      // 2. Mientras el lease sigue vigente (< 30s), Worker 2 no puede reclamar ni robar el mensaje.
      currentNow = new Date('2026-12-09T12:00:20.000Z');
      expect(await leaseRepo.findPendingOutboxMessages(10)).toEqual([]);
      expect(await leaseRepo.claimOutboxMessageForDelivery(w1Batch[0].id)).toBeNull();

      // 3. Al vencer el lease (>= 30s), findPending no roba EN_PROCESO; el sweeper recupera con retryCount=1 y backoff.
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

      // Antes de nextRetryAt (+30s < +60s) no puede reclamarse; al avanzar tras nextRetryAt, Worker 2 reclama con token2.
      currentNow = new Date('2026-12-09T12:01:00.000Z');
      expect(await leaseRepo.findPendingOutboxMessages(10)).toEqual([]);

      currentNow = new Date('2026-12-09T12:01:31.000Z');
      const w2Batch = await leaseRepo.findPendingOutboxMessages(10, 'worker-2');
      expect(w2Batch).toHaveLength(1);
      const token2 = w2Batch[0].claimToken!;
      expect(token2).not.toBe(token1);
      expect(w2Batch[0].lockedBy).toBe('worker-2');

      // 4. Worker 1 (antiguo, con token1) intenta validar o cerrar y es rechazado por fencing estricto.
      expect(await leaseRepo.claimOutboxMessageForDelivery(w1Batch[0].id, token1, leaseRepo.workerId)).toBeNull();
      expect(await leaseRepo.markOutboxProcessed(w1Batch[0].id, token1, leaseRepo.workerId)).toBe(false);
      expect(await leaseRepo.markOutboxFailed(w1Batch[0].id, 'stale failure', { claimToken: token1, workerId: leaseRepo.workerId })).toBe(false);
      expect(leaseRepo.outbox[0].status).toBe('EN_PROCESO');
      expect(leaseRepo.outbox[0].retryCount).toBe(1);

      // Worker 2 (con token2) valida, envía y cierra exitosamente.
      const claimedW2 = await leaseRepo.claimOutboxMessageForDelivery(w1Batch[0].id, token2, 'worker-2');
      expect(claimedW2?.claimToken).toBe(token2);
      expect(await leaseRepo.markOutboxProcessed(w1Batch[0].id, token2, 'worker-2')).toBe(true);
      expect(leaseRepo.outbox).toHaveLength(0);

      // 5. Un mensaje FALLIDO definitivo (retryCount >= maxRetries) nunca se recupera aunque tenga lockedUntil vencido.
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

    it('reproduce carrera lenta (>30s): ambos envíos externos corren en paralelo (at-least-once) y el fencing bloquea sobrescritura de Worker A', async () => {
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

      // 1-2. Worker A reclama (tokenA, lockedBy=workerA) e inicia el envío lento al proveedor externo.
      const runA = workerA.processPendingMessages(10);
      await sendStartedA.promise;
      expect(claimedTokens.workerA).toBeTruthy();
      expect(sharedRepo.outbox[0]).toMatchObject({
        id: targetId,
        status: 'EN_PROCESO',
        lockedBy: 'workerA',
        claimToken: claimedTokens.workerA,
      });

      // 3. El reloj controlado supera el lease de 30s -> sweeper recupera con retryCount=1 y backoff (~60s).
      nowMs += DEFAULT_OUTBOX_LEASE_MS + 1_000;
      await sharedRepo.recoverExpiredOutboxLeases({
        retryPolicy: new OutboxRetryPolicy({ random: () => 0 }),
      });
      nowMs += 60_000;

      // 4-5. Worker B reclama con nuevo claim_token y lockedBy=workerB e inicia segundo envío en paralelo.
      const runB = workerB.processPendingMessages(10);
      await sendStartedB.promise;
      expect(claimedTokens.workerB).toBeTruthy();
      expect(claimedTokens.workerB).not.toBe(claimedTokens.workerA);
      expect(maxConcurrentExternalSends).toBe(2);
      expect(activeExternalSends).toBe(2);

      // 6. Worker A termina mientras Worker B sigue enviando: fencing rechaza markOutboxProcessed(tokenA, workerA) y preserva tokenB.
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

      // Worker B termina después: cierra exitosamente el único estado válido sin claims huérfanos.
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

    it('rechaza errores tardíos de Worker A tras completar Worker B y aplica reintento explícito ante resultados externos ambiguos vigentes', async () => {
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

      // Caso A: reclamo vigente falla por timeout ambiguo -> reintento explícito (PENDIENTE + retryCount=1 + nextRetryAt)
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

      // Antes de nextRetryAt no se reintenta; tras avanzar +60s inicia el reintento.
      expect(await retryRepo.findPendingOutboxMessages(10)).toEqual([]);
      nowMs += 60_000;

      // Caso B: en el reintento, Worker A vuelve a colgar >30s, sweeper recupera, Worker B envía (ENVIADO),
      // y luego Worker A rechaza por timeout tardío -> fencing impide reencolar o alterar el estado ENVIADO.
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

    it('aplica política fail-closed si falla renewOutboxLeases: corta ítems en cola y protege HTTP en curso', async () => {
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

      // Espera a que dispare el heartbeat fallido (15 ms) mientras 1 y 2 siguen en vuelo.
      await new Promise((r) => setTimeout(r, 40));
      releaseInFlight.resolve();

      const result = await cyclePromise;
      expect(result.abortedByHeartbeat).toBe(true);
      expect(result.processed).toBe(2);
      expect(dispatchedIds).toHaveLength(2);
      // Los ítems 3 y 4 quedan intactos en EN_PROCESO para ser recuperados por el sweeper tras vencer el lease.
      expect(repo.outbox).toHaveLength(2);
      expect(repo.outbox.every((item) => item.status === 'EN_PROCESO')).toBe(true);
      expect(logs.some((entry) => (entry.obj as { outcome?: string }).outcome === 'batch_aborted_heartbeat_failed')).toBe(true);
    });

    it('manda a FALLIDO directo en error permanente, propaga metadata y nunca filtra PII en logs ni lastError', async () => {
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

      // Falla permanente -> directo a FALLIDO con retryCount = 1 sin esperar 5 reintentos y error sanitizado.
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

    it('rechaza markOutboxProcessed y markOutboxFailed cuando el lease ya expiró aunque el sweeper aún no haya corrido', async () => {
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

      // Lease vigente: permite actualizar (markOutboxProcessed) y rechaza token/worker incorrecto.
      expect(await repo.markOutboxProcessed(msgOk.id, 'wrong-token')).toBe(false);
      expect(await repo.markOutboxProcessed(msgOk.id, msgOk.claimToken!, 'other-worker')).toBe(false);
      expect(await repo.markOutboxProcessed(msgOk.id, msgOk.claimToken!)).toBe(true);

      // Avanza el reloj exactamente hasta expirar el lease (> 30s) SIN haber ejecutado sweeper.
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

      // Usuario anonimizado también bloqueado.
      repo.blockedRecipientIds.add('u-exp-2');
      nowMs -= DEFAULT_OUTBOX_LEASE_MS - 1_000;
      expect(await repo.markOutboxProcessed(msgExpired.id, msgExpired.claimToken!)).toBe(false);
    });

    it('PR-3.5: elimina camino silencioso ENVIADO en canales no soportados (marca FALLIDO permanente)', async () => {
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

import { describe, expect, it, beforeEach } from 'vitest';
import { NotificationsServiceImpl } from '../../../src/modules/notifications/services/impl/notifications.service.impl';
import { OutboxProcessorService, type IOutboxEmailSender } from '../../../src/modules/notifications/services/outbox-processor.service';
import { DEFAULT_OUTBOX_LEASE_MS, type INotificationRepository } from '../../../src/modules/notifications/repositories/notification.repository';
import { InMemoryNotificationRepository } from '../support/fixtures';
import { ResourceNotFoundException } from '../../../src/shared/errors/app.exception';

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

      // 3. Al vencer el lease (>= 30s), Worker 2 recupera el mensaje con un nuevo claimToken T2.
      currentNow = new Date('2026-12-09T12:00:31.000Z');
      const w2Batch = await leaseRepo.findPendingOutboxMessages(10);
      expect(w2Batch).toHaveLength(1);
      const token2 = w2Batch[0].claimToken!;
      expect(token2).not.toBe(token1);

      // 4. Worker 1 (antiguo, con token1) intenta validar o cerrar y es rechazado por fencing.
      expect(await leaseRepo.claimOutboxMessageForDelivery(w1Batch[0].id, token1)).toBeNull();
      expect(await leaseRepo.markOutboxProcessed(w1Batch[0].id, token1)).toBe(false);
      expect(await leaseRepo.markOutboxFailed(w1Batch[0].id, 'stale failure', token1)).toBe(false);
      expect(leaseRepo.outbox[0].status).toBe('EN_PROCESO');
      expect(leaseRepo.outbox[0].retryCount).toBe(0);

      // Worker 2 (con token2) valida, envía y cierra exitosamente.
      const claimedW2 = await leaseRepo.claimOutboxMessageForDelivery(w1Batch[0].id, token2);
      expect(claimedW2?.claimToken).toBe(token2);
      expect(await leaseRepo.markOutboxProcessed(w1Batch[0].id, token2)).toBe(true);
      expect(leaseRepo.outbox).toHaveLength(0);

      // 5. Un mensaje FALLIDO definitivo (retryCount >= maxRetries) nunca se recupera aunque tenga lockedUntil vencido.
      await leaseRepo.createOutboxMessage({
        recipientId: 'u-dead-letter',
        destination: 'dlq@escuelaing.edu.co',
        subject: 'DLQ definitivo',
        content: 'No debe reintentarse',
      });
      leaseRepo.outbox[0].status = 'FALLIDO';
      leaseRepo.outbox[0].retryCount = 3;
      leaseRepo.outbox[0].lockedUntil = new Date('2026-12-09T11:00:00.000Z');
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
        findPendingOutboxMessages: async (limit) => {
          const rows = await sharedRepo.findPendingOutboxMessages(limit);
          if (rows[0]?.claimToken) {
            claimedTokens[workerKey] = rows[0].claimToken;
          }
          return rows;
        },
        claimOutboxMessageForDelivery: (id, expectedToken) =>
          sharedRepo.claimOutboxMessageForDelivery(id, expectedToken),
        markOutboxProcessed: (id, claimToken) => sharedRepo.markOutboxProcessed(id, claimToken),
        markOutboxFailed: (id, err, claimToken) => sharedRepo.markOutboxFailed(id, err, claimToken),
      });

      const sendStartedA = createDeferred();
      const sendStartedB = createDeferred();
      const releaseSendA = createDeferred();
      const releaseSendB = createDeferred();
      const timeline: string[] = [];
      let activeExternalSends = 0;
      let maxConcurrentExternalSends = 0;

      const workerA = new OutboxProcessorService(spyRepo('workerA'), {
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
      });
      const workerB = new OutboxProcessorService(spyRepo('workerB'), {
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
      });

      // 1-2. Worker A reclama (tokenA) e inicia el envío lento al proveedor externo.
      const runA = workerA.processPendingMessages(10);
      await sendStartedA.promise;
      expect(claimedTokens.workerA).toBeTruthy();
      expect(sharedRepo.outbox[0]).toMatchObject({
        id: targetId,
        status: 'EN_PROCESO',
        claimToken: claimedTokens.workerA,
      });

      // 3. El reloj controlado supera el lease de 30s (> 30_000 ms sin esperas reales).
      nowMs += DEFAULT_OUTBOX_LEASE_MS + 1_000;

      // 4-5. Worker B recupera el mensaje con un nuevo claim_token e inicia un segundo envío en paralelo.
      const runB = workerB.processPendingMessages(10);
      await sendStartedB.promise;
      expect(claimedTokens.workerB).toBeTruthy();
      expect(claimedTokens.workerB).not.toBe(claimedTokens.workerA);
      expect(maxConcurrentExternalSends).toBe(2);
      expect(activeExternalSends).toBe(2);

      // 6. Worker A termina mientras Worker B sigue enviando: fencing rechaza markOutboxProcessed(tokenA) y preserva tokenB.
      releaseSendA.resolve();
      const resultA = await runA;
      expect(resultA).toEqual({ processed: 0, failed: 0 });
      expect(sharedRepo.outbox[0]).toMatchObject({
        id: targetId,
        status: 'EN_PROCESO',
        claimToken: claimedTokens.workerB,
        retryCount: 0,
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

      // Caso A: reclamo vigente falla por timeout ambiguo -> reintento explícito (PENDIENTE + retryCount=1 + lastError)
      const activeFailProcessor = new OutboxProcessorService(retryRepo, {
        send: async () => {
          throw new Error('Provider 504 Gateway Timeout (delivery outcome unknown)');
        },
      });
      expect(await activeFailProcessor.processPendingMessages(10)).toEqual({ processed: 0, failed: 1 });
      expect(retryRepo.outbox[0]).toMatchObject({
        status: 'PENDIENTE',
        retryCount: 1,
        claimToken: null,
        lockedUntil: null,
        lastError: 'Provider 504 Gateway Timeout (delivery outcome unknown)',
      });

      // Caso B: en el reintento, Worker A vuelve a colgar >30s, Worker B recupera y envía (ENVIADO),
      // y luego Worker A rechaza por timeout tardío -> fencing impide reencolar o alterar el estado ENVIADO.
      const startedA = createDeferred();
      const releaseA = createDeferred();
      const workerSlowA = new OutboxProcessorService(retryRepo, {
        send: async () => {
          startedA.resolve();
          await releaseA.promise;
        },
      });
      const workerFastB = new OutboxProcessorService(retryRepo, {
        send: async () => {},
      });

      const pendingA = workerSlowA.processPendingMessages(10);
      await startedA.promise;
      nowMs += DEFAULT_OUTBOX_LEASE_MS + 1_000;

      expect(await workerFastB.processPendingMessages(10)).toEqual({ processed: 1, failed: 0 });
      expect(retryRepo.outbox).toHaveLength(0);

      releaseA.reject(new Error('Late socket hang up after Worker B already delivered'));
      expect(await pendingA).toEqual({ processed: 0, failed: 0 });
      expect(retryRepo.outbox).toHaveLength(0);
    });
  });
});

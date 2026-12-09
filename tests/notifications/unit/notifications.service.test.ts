import { describe, expect, it, beforeEach } from 'vitest';
import { NotificationsServiceImpl } from '../../../src/modules/notifications/services/impl/notifications.service.impl';
import { OutboxProcessorService, type IOutboxEmailSender } from '../../../src/modules/notifications/services/outbox-processor.service';
import { InMemoryNotificationRepository } from '../support/fixtures';
import { ResourceNotFoundException } from '../../../src/shared/errors/app.exception';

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

      // Incluso si findPending y claim devolvieran un registro EMAIL sin destination, OutboxProcessorService no lo marca ENVIADO.
      repository.findPendingOutboxMessages = async () => [...repository.outbox];
      repository.claimOutboxMessageForDelivery = async (id) =>
        repository.outbox.find((m) => m.id === id) ?? null;

      const resForcedNull = await processorNoDest.processPendingMessages(10);
      expect(resForcedNull).toEqual({ processed: 0, failed: 1 });
      expect(repository.outbox[0].retryCount).toBe(1);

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
  });
});

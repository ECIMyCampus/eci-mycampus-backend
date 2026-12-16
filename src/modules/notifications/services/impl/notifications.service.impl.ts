import { randomUUID } from 'node:crypto';
import type { ITransactionalOutboxWriter } from '../../../../shared/application/outbox';
import type { IUnitOfWork } from '../../../../shared/application/unit-of-work';
import { ResourceNotFoundException } from '../../../../shared/errors/app.exception';
import type { NotificationSummaryResponseDTO } from '../../models/dto/response/notification.response.dto';
import type { INotificationRepository } from '../../repositories/notification.repository';
import type { EnqueueNotificationParams, INotificationsService } from '../notifications.service';

export class NotificationsServiceImpl implements INotificationsService {
  constructor(
    private readonly notificationRepository: INotificationRepository,
    private readonly unitOfWork?: IUnitOfWork,
    private readonly outboxWriter?: ITransactionalOutboxWriter,
  ) {}

  async getUserNotifications(userId: string): Promise<NotificationSummaryResponseDTO> {
    const [unreadCount, notifications] = await Promise.all([
      this.notificationRepository.countUnread(userId),
      this.notificationRepository.findUserNotifications(userId),
    ]);

    return { unreadCount, notifications };
  }

  async markAsRead(notificationId: string, userId: string): Promise<void> {
    const updated = await this.notificationRepository.markAsRead(notificationId, userId);
    if (!updated) {
      throw new ResourceNotFoundException(`Notificación con ID '${notificationId}' no encontrada.`);
    }
  }

  async markAllAsRead(userId: string): Promise<{ updatedCount: number }> {
    const count = await this.notificationRepository.markAllAsRead(userId);
    return { updatedCount: count };
  }

  /**
   * Standalone notification enqueueing for independent callers.
   * Wraps InAppNotification + NotificationOutbox in a single ACID transaction when UoW is configured.
   */
  async enqueueNotification(params: EnqueueNotificationParams): Promise<void> {
    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      await this.unitOfWork.execute(async (tx) => {
        await outboxWriter.enqueue(tx, {
          recipientId: params.userId,
          eventType: 'GENERIC_NOTIFICATION',
          idempotencyKey: `mc:v1:STANDALONE:${params.userId}:${randomUUID()}`,
          title: params.title,
          message: params.message,
          notificationType: params.type,
          linkUrl: params.linkUrl ?? null,
          channel: params.email ? 'EMAIL' : 'IN_APP',
          email: params.email ?? null,
          createInApp: true,
          createOutbox: Boolean(params.email),
        });
      });
      return;
    }

    // Fallback for isolated in-memory unit tests without Prisma/UoW.
    await this.notificationRepository.createInAppNotification({
      userId: params.userId,
      title: params.title,
      message: params.message,
      type: params.type,
      linkUrl: params.linkUrl,
    });

    if (params.email) {
      await this.notificationRepository.createOutboxMessage({
        recipientId: params.userId,
        channel: 'EMAIL',
        destination: params.email,
        subject: params.title,
        content: params.message,
        payload: { linkUrl: params.linkUrl, type: params.type },
      });
    }
  }
}

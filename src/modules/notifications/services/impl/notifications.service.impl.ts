import { ResourceNotFoundException } from '../../../../shared/errors/app.exception';
import type { NotificationSummaryResponseDTO } from '../../models/dto/response/notification.response.dto';
import type { INotificationRepository } from '../../repositories/notification.repository';
import type { EnqueueNotificationParams, INotificationsService } from '../notifications.service';

export class NotificationsServiceImpl implements INotificationsService {
  constructor(private readonly notificationRepository: INotificationRepository) {}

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

  async enqueueNotification(params: EnqueueNotificationParams): Promise<void> {
    // 1. Notificación in-app interactiva (RF-NOT-01)
    await this.notificationRepository.createInAppNotification({
      userId: params.userId,
      title: params.title,
      message: params.message,
      type: params.type,
      linkUrl: params.linkUrl,
    });

    // 2. Notificación transactional outbox por correo si aplica (RNF-DIS-01, RF-NOT-03)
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

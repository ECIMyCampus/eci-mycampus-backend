import type { InAppNotificationDTO } from '../../../src/modules/notifications/models/dto/response/notification.response.dto';
import type {
  INotificationRepository,
  OutboxMessage,
} from '../../../src/modules/notifications/repositories/notification.repository';

export class InMemoryNotificationRepository implements INotificationRepository {
  notifications: InAppNotificationDTO[] = [];
  outbox: OutboxMessage[] = [];

  async findUserNotifications(userId: string): Promise<InAppNotificationDTO[]> {
    return this.notifications.filter((n) => n.userId === userId);
  }

  async countUnread(userId: string): Promise<number> {
    return this.notifications.filter((n) => n.userId === userId && !n.isRead).length;
  }

  async markAsRead(notificationId: string, userId: string): Promise<boolean> {
    const item = this.notifications.find((n) => n.id === notificationId && n.userId === userId);
    if (!item) return false;
    item.isRead = true;
    item.readAt = new Date().toISOString();
    return true;
  }

  async markAllAsRead(userId: string): Promise<number> {
    let count = 0;
    for (const n of this.notifications) {
      if (n.userId === userId && !n.isRead) {
        n.isRead = true;
        n.readAt = new Date().toISOString();
        count++;
      }
    }
    return count;
  }

  async createInAppNotification(data: {
    userId: string;
    title: string;
    message: string;
    type?: string;
    linkUrl?: string;
  }): Promise<void> {
    this.notifications.push({
      id: `notif-${this.notifications.length + 1}`,
      userId: data.userId,
      title: data.title,
      message: data.message,
      type: data.type ?? 'INFO',
      isRead: false,
      readAt: null,
      linkUrl: data.linkUrl ?? null,
      createdAt: new Date().toISOString(),
    });
  }

  async createOutboxMessage(data: {
    recipientId: string;
    channel?: string;
    destination?: string | null;
    subject: string;
    content: string;
    payload?: any;
  }): Promise<void> {
    this.outbox.push({
      id: `outbox-${this.outbox.length + 1}`,
      recipientId: data.recipientId,
      channel: data.channel ?? 'EMAIL',
      destination: data.destination ?? null,
      subject: data.subject,
      content: data.content,
      payload: data.payload,
      retryCount: 0,
      maxRetries: 3,
      status: 'PENDIENTE',
    });
  }

  async findPendingOutboxMessages(limit = 20): Promise<OutboxMessage[]> {
    return this.outbox
      .filter(
        (m) =>
          (m.status ?? 'PENDIENTE') === 'PENDIENTE' &&
          m.retryCount < m.maxRetries &&
          (m.channel !== 'EMAIL' || Boolean(m.destination)),
      )
      .slice(0, limit);
  }

  async claimOutboxMessageForDelivery(id: string): Promise<OutboxMessage | null> {
    const item = this.outbox.find((m) => m.id === id);
    if (
      !item ||
      ((item.status ?? 'PENDIENTE') !== 'PENDIENTE' && item.status !== 'EN_PROCESO') ||
      item.retryCount >= item.maxRetries ||
      (item.channel === 'EMAIL' && !item.destination)
    ) {
      return null;
    }
    item.status = 'EN_PROCESO';
    return { ...item };
  }

  async markOutboxProcessed(id: string): Promise<boolean> {
    const idx = this.outbox.findIndex((m) => m.id === id);
    if (idx === -1) return false;
    const item = this.outbox[idx];
    if (
      ((item.status ?? 'PENDIENTE') !== 'PENDIENTE' && item.status !== 'EN_PROCESO') ||
      (item.channel === 'EMAIL' && !item.destination)
    ) {
      return false;
    }
    this.outbox.splice(idx, 1);
    return true;
  }

  async markOutboxFailed(id: string, _error: string): Promise<boolean> {
    const item = this.outbox.find((m) => m.id === id);
    if (!item) return false;
    if (
      ((item.status ?? 'PENDIENTE') !== 'PENDIENTE' && item.status !== 'EN_PROCESO') ||
      (item.channel === 'EMAIL' && !item.destination)
    ) {
      return false;
    }
    item.retryCount++;
    item.status = item.retryCount >= item.maxRetries ? 'FALLIDO' : 'PENDIENTE';
    return true;
  }
}

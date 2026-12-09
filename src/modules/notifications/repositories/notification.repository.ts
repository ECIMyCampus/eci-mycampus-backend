import type { InAppNotificationDTO } from '../models/dto/response/notification.response.dto';

export interface OutboxMessage {
  id: string;
  recipientId: string;
  channel: string;
  destination: string | null;
  subject: string;
  content: string;
  payload: any;
  retryCount: number;
  maxRetries: number;
  status?: 'PENDIENTE' | 'EN_PROCESO' | 'ENVIADO' | 'FALLIDO';
}

export interface INotificationRepository {
  findUserNotifications(userId: string): Promise<InAppNotificationDTO[]>;
  countUnread(userId: string): Promise<number>;
  markAsRead(notificationId: string, userId: string): Promise<boolean>;
  markAllAsRead(userId: string): Promise<number>;

  createInAppNotification(data: {
    userId: string;
    title: string;
    message: string;
    type?: string;
    linkUrl?: string;
  }): Promise<void>;

  createOutboxMessage(data: {
    recipientId: string;
    channel?: string;
    destination?: string | null;
    subject: string;
    content: string;
    payload?: any;
  }): Promise<void>;

  findPendingOutboxMessages(limit?: number): Promise<OutboxMessage[]>;
  claimOutboxMessageForDelivery(id: string): Promise<OutboxMessage | null>;
  markOutboxProcessed(id: string): Promise<boolean>;
  markOutboxFailed(id: string, error: string): Promise<boolean>;
}

import type { InAppNotificationDTO } from '../models/dto/response/notification.response.dto';

export const DEFAULT_OUTBOX_LEASE_MS = 30_000;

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
  lockedUntil?: Date | null;
  claimToken?: string | null;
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
    eventType?: string;
    idempotencyKey?: string;
    channel?: string;
    destination?: string | null;
    subject: string;
    content: string;
    payload?: any;
    maxRetries?: number;
  }): Promise<void>;

  findPendingOutboxMessages(limit?: number): Promise<OutboxMessage[]>;
  claimOutboxMessageForDelivery(id: string, expectedClaimToken?: string): Promise<OutboxMessage | null>;
  markOutboxProcessed(id: string, claimToken?: string): Promise<boolean>;
  markOutboxFailed(id: string, error: string, claimToken?: string): Promise<boolean>;
}

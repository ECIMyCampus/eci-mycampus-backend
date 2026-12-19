import type { InAppNotificationDTO } from '../models/dto/response/notification.response.dto';
import type { OutboxRetryPolicy } from '../services/outbox-retry-policy';

export const DEFAULT_OUTBOX_LEASE_MS = 30_000;

export interface OutboxMessage {
  id: string;
  recipientId: string;
  eventType?: string;
  idempotencyKey?: string | null;
  channel: string;
  destination: string | null;
  subject: string;
  content: string;
  payload: unknown;
  retryCount: number;
  maxRetries: number;
  status?: 'PENDIENTE' | 'EN_PROCESO' | 'ENVIADO' | 'FALLIDO';
  lockedBy?: string | null;
  lockedUntil?: Date | null;
  claimToken?: string | null;
  nextRetryAt?: Date | null;
  traceparent?: string | null;
  createdAt?: Date;
}

export interface MarkOutboxFailedOptions {
  claimToken?: string;
  workerId?: string;
  delayMs?: number | null;
  forcePermanent?: boolean;
}

export interface RecoverExpiredLeasesOptions {
  limit?: number;
  retryPolicy?: OutboxRetryPolicy;
}

export interface RecoveredOutboxLease {
  id: string;
  eventType: string;
  status: 'PENDIENTE' | 'FALLIDO';
  retryCount: number;
  nextRetryAt: Date | null;
  reason: 'lease_expired' | 'recipient_anonymized' | 'missing_destination';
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
    payload?: unknown;
    maxRetries?: number;
    traceparent?: string | null;
  }): Promise<void>;

  findPendingOutboxMessages(limit?: number, workerId?: string): Promise<OutboxMessage[]>;
  claimOutboxMessageForDelivery(
    id: string,
    expectedClaimToken?: string,
    workerId?: string,
  ): Promise<OutboxMessage | null>;
  markOutboxProcessed(id: string, claimToken?: string, workerId?: string): Promise<boolean>;
  markOutboxFailed(
    id: string,
    error: string,
    claimTokenOrOptions?: string | MarkOutboxFailedOptions,
  ): Promise<boolean>;
  renewOutboxLeases?(entries: ReadonlyArray<{ id: string; claimToken: string }>, workerId?: string): Promise<string[]>;
  recoverExpiredOutboxLeases?(options?: RecoverExpiredLeasesOptions): Promise<RecoveredOutboxLease[]>;
}

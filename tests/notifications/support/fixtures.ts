import { randomUUID } from 'node:crypto';
import type { InAppNotificationDTO } from '../../../src/modules/notifications/models/dto/response/notification.response.dto';
import {
  DEFAULT_OUTBOX_LEASE_MS,
  type INotificationRepository,
  type OutboxMessage,
} from '../../../src/modules/notifications/repositories/notification.repository';

export interface InMemoryOutboxRecord extends OutboxMessage {
  eventType?: string;
  idempotencyKey?: string | null;
  lastError?: string | null;
}

export class InMemoryNotificationRepository implements INotificationRepository {
  notifications: InAppNotificationDTO[] = [];
  outbox: InMemoryOutboxRecord[] = [];
  leaseDurationMs: number;
  clock: () => Date;

  constructor(options: { leaseDurationMs?: number; clock?: () => Date } = {}) {
    this.leaseDurationMs = Math.max(1, options.leaseDurationMs ?? DEFAULT_OUTBOX_LEASE_MS);
    this.clock = options.clock ?? (() => new Date());
  }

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
    eventType?: string;
    idempotencyKey?: string;
    subject: string;
    content: string;
    payload?: Record<string, unknown>;
    maxRetries?: number;
  }): Promise<void> {
    this.outbox.push({
      id: `outbox-${this.outbox.length + 1}`,
      recipientId: data.recipientId,
      channel: data.channel ?? 'EMAIL',
      destination: data.destination ?? null,
      eventType: data.eventType ?? 'GENERIC_NOTIFICATION',
      idempotencyKey: data.idempotencyKey ?? null,
      subject: data.subject,
      content: data.content,
      payload: data.payload,
      retryCount: 0,
      maxRetries: data.maxRetries ?? 5,
      status: 'PENDIENTE',
      lockedUntil: null,
      claimToken: null,
    });
  }

  async findPendingOutboxMessages(limit = 20): Promise<OutboxMessage[]> {
    const now = this.clock();
    const leaseUntil = new Date(now.getTime() + this.leaseDurationMs);
    const eligible = this.outbox
      .filter((m) => {
        const status = m.status ?? 'PENDIENTE';
        const isExpiredInFlight =
          status === 'EN_PROCESO' && (m.lockedUntil === null || m.lockedUntil === undefined || m.lockedUntil <= now);
        return (
          (status === 'PENDIENTE' || isExpiredInFlight) &&
          m.retryCount < m.maxRetries &&
          (m.channel !== 'EMAIL' || Boolean(m.destination))
        );
      })
      .slice(0, limit);

    return eligible.map((item) => {
      item.status = 'EN_PROCESO';
      item.lockedUntil = leaseUntil;
      item.claimToken = randomUUID();
      return { ...item };
    });
  }

  async claimOutboxMessageForDelivery(id: string, expectedClaimToken?: string): Promise<OutboxMessage | null> {
    const now = this.clock();
    const leaseUntil = new Date(now.getTime() + this.leaseDurationMs);
    const item = this.outbox.find((m) => m.id === id);
    const status = item?.status ?? 'PENDIENTE';
    if (
      !item ||
      (status !== 'PENDIENTE' && status !== 'EN_PROCESO') ||
      item.retryCount >= item.maxRetries ||
      (item.channel === 'EMAIL' && !item.destination)
    ) {
      return null;
    }

    if (expectedClaimToken !== undefined) {
      if (status !== 'EN_PROCESO' || item.claimToken !== expectedClaimToken) {
        return null;
      }
      item.lockedUntil = leaseUntil;
      return { ...item };
    }

    if (status === 'EN_PROCESO' && item.lockedUntil !== null && item.lockedUntil !== undefined && item.lockedUntil > now) {
      return null;
    }

    item.status = 'EN_PROCESO';
    item.lockedUntil = leaseUntil;
    item.claimToken = randomUUID();
    return { ...item };
  }

  async markOutboxProcessed(id: string, claimToken?: string): Promise<boolean> {
    const idx = this.outbox.findIndex((m) => m.id === id);
    if (idx === -1) return false;
    const item = this.outbox[idx];
    const status = item.status ?? 'PENDIENTE';
    if (
      (claimToken !== undefined ? status !== 'EN_PROCESO' || item.claimToken !== claimToken : status !== 'PENDIENTE' && status !== 'EN_PROCESO') ||
      (item.channel === 'EMAIL' && !item.destination)
    ) {
      return false;
    }
    item.lockedUntil = null;
    item.claimToken = null;
    this.outbox.splice(idx, 1);
    return true;
  }

  async markOutboxFailed(id: string, error: string, claimToken?: string): Promise<boolean> {
    const item = this.outbox.find((m) => m.id === id);
    if (!item) return false;
    const status = item.status ?? 'PENDIENTE';
    if (
      (claimToken !== undefined ? status !== 'EN_PROCESO' || item.claimToken !== claimToken : status !== 'PENDIENTE' && status !== 'EN_PROCESO') ||
      (item.channel === 'EMAIL' && !item.destination)
    ) {
      return false;
    }
    item.retryCount++;
    item.lastError = error;
    item.status = item.retryCount >= item.maxRetries ? 'FALLIDO' : 'PENDIENTE';
    item.lockedUntil = null;
    item.claimToken = null;
    return true;
  }
}

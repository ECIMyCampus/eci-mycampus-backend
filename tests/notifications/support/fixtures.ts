import { randomUUID } from 'node:crypto';
import type { InAppNotificationDTO } from '../../../src/modules/notifications/models/dto/response/notification.response.dto';
import {
  DEFAULT_OUTBOX_LEASE_MS,
  type INotificationRepository,
  type MarkOutboxFailedOptions,
  type OutboxMessage,
  type RecoverExpiredLeasesOptions,
  type RecoveredOutboxLease,
} from '../../../src/modules/notifications/repositories/notification.repository';
import { OutboxRetryPolicy, sanitizeOutboxErrorMessage } from '../../../src/modules/notifications/services/outbox-retry-policy';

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
  workerId: string;
  /** Tracks IDs whose recipients were anonymized in unit tests when users table is absent. */
  blockedRecipientIds = new Set<string>();

  constructor(options: { leaseDurationMs?: number; clock?: () => Date; workerId?: string } = {}) {
    this.leaseDurationMs = Math.max(1, options.leaseDurationMs ?? DEFAULT_OUTBOX_LEASE_MS);
    this.clock = options.clock ?? (() => new Date());
    this.workerId = options.workerId?.trim() || `inmem-worker:${randomUUID().slice(0, 8)}`;
  }

  getWorkerId(): string {
    return this.workerId;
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
    payload?: unknown;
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
      lockedBy: null,
      lockedUntil: null,
      claimToken: null,
      nextRetryAt: null,
      traceparent: null,
      createdAt: this.clock(),
    });
  }

  async findPendingOutboxMessages(limit = 20, workerId = this.workerId): Promise<OutboxMessage[]> {
    const effectiveWorkerId = workerId.trim();
    if (!effectiveWorkerId) return [];

    const now = this.clock();
    const leaseUntil = new Date(now.getTime() + this.leaseDurationMs);
    const eligible = this.outbox
      .filter((m) => {
        const status = m.status ?? 'PENDIENTE';
        const isRetryReady = m.nextRetryAt === null || m.nextRetryAt === undefined || m.nextRetryAt <= now;
        return (
          status === 'PENDIENTE' &&
          isRetryReady &&
          m.retryCount < m.maxRetries &&
          !this.blockedRecipientIds.has(m.recipientId) &&
          (m.channel !== 'EMAIL' || Boolean(m.destination))
        );
      })
      .slice(0, limit);

    return eligible.map((item) => {
      item.status = 'EN_PROCESO';
      item.lockedBy = effectiveWorkerId;
      item.lockedUntil = leaseUntil;
      item.claimToken = randomUUID();
      return { ...item };
    });
  }

  async renewOutboxLeases(
    entries: ReadonlyArray<{ id: string; claimToken: string }>,
    workerId = this.workerId,
  ): Promise<string[]> {
    const effectiveWorkerId = workerId.trim();
    if (!effectiveWorkerId) return [];

    const now = this.clock();
    const newLeaseUntil = new Date(now.getTime() + this.leaseDurationMs);
    const renewed: string[] = [];

    for (const entry of entries) {
      const token = entry.claimToken.trim();
      const item = this.outbox.find((m) => m.id === entry.id);
      if (
        !item ||
        !token ||
        item.status !== 'EN_PROCESO' ||
        item.lockedBy === null ||
        item.lockedBy !== effectiveWorkerId ||
        item.claimToken === null ||
        item.claimToken !== token ||
        !item.lockedUntil ||
        item.lockedUntil <= now ||
        this.blockedRecipientIds.has(item.recipientId)
      ) {
        continue;
      }

      item.lockedUntil = newLeaseUntil;
      renewed.push(item.id);
    }

    return renewed;
  }

  async recoverExpiredOutboxLeases(options: RecoverExpiredLeasesOptions = {}): Promise<RecoveredOutboxLease[]> {
    const now = this.clock();
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 20)));
    const retryPolicy = options.retryPolicy ?? new OutboxRetryPolicy();
    const recovered: RecoveredOutboxLease[] = [];

    const expired = this.outbox
      .filter(
        (m) =>
          m.status === 'EN_PROCESO' &&
          (m.lockedUntil === null || m.lockedUntil === undefined || m.lockedUntil <= now),
      )
      .slice(0, safeLimit);

    for (const item of expired) {
      if (this.blockedRecipientIds.has(item.recipientId)) {
        item.status = 'FALLIDO';
        item.destination = null;
        item.lockedBy = null;
        item.lockedUntil = null;
        item.claimToken = null;
        item.nextRetryAt = null;
        item.lastError = 'Canceled due to user anonymization';
        recovered.push({
          id: item.id,
          eventType: item.eventType ?? 'GENERIC_NOTIFICATION',
          status: 'FALLIDO',
          retryCount: item.retryCount,
          nextRetryAt: null,
          reason: 'recipient_anonymized',
        });
        continue;
      }

      if (item.channel === 'EMAIL' && !item.destination) {
        item.retryCount++;
        item.status = 'FALLIDO';
        item.lockedBy = null;
        item.lockedUntil = null;
        item.claimToken = null;
        item.nextRetryAt = null;
        item.lastError = 'Missing destination address for EMAIL outbox channel';
        recovered.push({
          id: item.id,
          eventType: item.eventType ?? 'GENERIC_NOTIFICATION',
          status: 'FALLIDO',
          retryCount: item.retryCount,
          nextRetryAt: null,
          reason: 'missing_destination',
        });
        continue;
      }

      const evaluation = retryPolicy.evaluateFailure({
        previousRetryCount: item.retryCount,
        maxRetries: item.maxRetries,
        error: new Error(item.lastError?.trim() || 'Lease expired before delivery confirmation'),
      });
      item.retryCount = evaluation.newRetryCount;
      item.status = evaluation.status;
      item.nextRetryAt = evaluation.delayMs !== null ? new Date(now.getTime() + evaluation.delayMs) : null;
      item.lastError = evaluation.sanitizedError;
      item.lockedBy = null;
      item.lockedUntil = null;
      item.claimToken = null;
      recovered.push({
        id: item.id,
        eventType: item.eventType ?? 'GENERIC_NOTIFICATION',
        status: evaluation.status,
        retryCount: item.retryCount,
        nextRetryAt: item.nextRetryAt,
        reason: 'lease_expired',
      });
    }

    return recovered;
  }

  async claimOutboxMessageForDelivery(
    id: string,
    expectedClaimToken?: string,
    workerId = this.workerId,
  ): Promise<OutboxMessage | null> {
    const effectiveWorkerId = workerId.trim();
    if (!effectiveWorkerId) return null;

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

    if (this.blockedRecipientIds.has(item.recipientId)) {
      item.status = 'FALLIDO';
      item.destination = null;
      item.lockedBy = null;
      item.lockedUntil = null;
      item.claimToken = null;
      item.nextRetryAt = null;
      item.lastError = 'Canceled due to user anonymization';
      return null;
    }

    if (expectedClaimToken !== undefined) {
      const expectedToken = expectedClaimToken.trim();
      if (
        !expectedToken ||
        status !== 'EN_PROCESO' ||
        item.lockedBy === null ||
        item.lockedBy !== effectiveWorkerId ||
        item.claimToken === null ||
        item.claimToken !== expectedToken ||
        !item.lockedUntil ||
        item.lockedUntil <= now
      ) {
        return null;
      }
      item.lockedUntil = leaseUntil;
      return { ...item };
    }

    const isRetryReady = item.nextRetryAt === null || item.nextRetryAt === undefined || item.nextRetryAt <= now;
    if (status !== 'PENDIENTE' || !isRetryReady) {
      return null;
    }

    item.status = 'EN_PROCESO';
    item.lockedBy = effectiveWorkerId;
    item.lockedUntil = leaseUntil;
    item.claimToken = randomUUID();
    return { ...item };
  }

  async markOutboxProcessed(id: string, claimToken?: string, workerId = this.workerId): Promise<boolean> {
    const fencedToken = claimToken?.trim();
    const effectiveWorkerId = workerId.trim();
    if (!fencedToken || !effectiveWorkerId) return false;

    const now = this.clock();
    const idx = this.outbox.findIndex((m) => m.id === id);
    if (idx === -1) return false;
    const item = this.outbox[idx];
    if (
      item.status !== 'EN_PROCESO' ||
      item.lockedBy === null ||
      item.lockedBy !== effectiveWorkerId ||
      item.claimToken === null ||
      item.claimToken !== fencedToken ||
      !item.lockedUntil ||
      item.lockedUntil <= now ||
      this.blockedRecipientIds.has(item.recipientId) ||
      (item.channel === 'EMAIL' && !item.destination)
    ) {
      return false;
    }
    item.lockedBy = null;
    item.lockedUntil = null;
    item.claimToken = null;
    item.nextRetryAt = null;
    this.outbox.splice(idx, 1);
    return true;
  }

  async markOutboxFailed(
    id: string,
    error: string,
    claimTokenOrOptions?: string | MarkOutboxFailedOptions,
  ): Promise<boolean> {
    const options: MarkOutboxFailedOptions =
      typeof claimTokenOrOptions === 'string'
        ? { claimToken: claimTokenOrOptions }
        : (claimTokenOrOptions ?? {});
    const fencedToken = options.claimToken?.trim();
    const effectiveWorkerId = (options.workerId ?? this.workerId).trim();
    if (!fencedToken || !effectiveWorkerId) return false;

    const now = this.clock();
    const item = this.outbox.find((m) => m.id === id);
    if (!item) return false;
    if (
      item.status !== 'EN_PROCESO' ||
      item.lockedBy === null ||
      item.lockedBy !== effectiveWorkerId ||
      item.claimToken === null ||
      item.claimToken !== fencedToken ||
      !item.lockedUntil ||
      item.lockedUntil <= now ||
      this.blockedRecipientIds.has(item.recipientId) ||
      (item.channel === 'EMAIL' && !item.destination)
    ) {
      return false;
    }

    item.retryCount++;
    item.lastError = sanitizeOutboxErrorMessage(error);
    const isTerminal = Boolean(options.forcePermanent) || item.retryCount >= item.maxRetries;
    item.status = isTerminal ? 'FALLIDO' : 'PENDIENTE';
    item.nextRetryAt =
      !isTerminal && typeof options.delayMs === 'number' && options.delayMs >= 0
        ? new Date(now.getTime() + options.delayMs)
        : null;
    item.lockedBy = null;
    item.lockedUntil = null;
    item.claimToken = null;
    return true;
  }
}

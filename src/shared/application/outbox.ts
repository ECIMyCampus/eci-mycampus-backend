import { createHash } from 'node:crypto';
import { ConflictException } from '../errors/app.exception';
import type { TransactionContext } from './unit-of-work';

export type OutboxEventType =
  | 'EMAIL_VERIFICATION'
  | 'REGISTRATION_CONFIRMED'
  | 'REGISTRATION_CANCELLED'
  | 'EVENT_PROPOSAL_SUBMITTED'
  | 'EVENT_APPROVED'
  | 'EVENT_REJECTED'
  | 'EVENT_CANCELLED'
  | 'EVENT_EXTENDED'
  | 'EVENT_RESCHEDULED'
  | 'EVENT_REMINDER_1H'
  | 'EVENT_REPORT_THRESHOLD_REACHED'
  | 'QA_NEW_QUESTION'
  | 'QA_QUESTION_ANSWERED'
  | 'QA_ANSWER_EDITED'
  | 'USER_ORGANIZER_DEACTIVATED_ALERT'
  | 'GENERIC_NOTIFICATION';

export interface TransactionalNotificationDraft {
  recipientId: string;
  eventType: OutboxEventType;
  idempotencyKey: string;
  title: string;
  message: string;
  notificationType?: string;
  linkUrl?: string | null;
  channel?: 'EMAIL' | 'IN_APP';
  email?: string | null;
  payload?: Record<string, unknown>;
  traceparent?: string | null;
  nextRetryAt?: Date | null;
  maxRetries?: number;
  createInApp?: boolean;
  createOutbox?: boolean;
}

/**
 * Mandatory transactional outbox writer contract.
 * `tx` is required on every method so business use cases cannot accidentally bypass the Unit of Work.
 */
export interface ITransactionalOutboxWriter {
  enqueue(tx: TransactionContext, draft: TransactionalNotificationDraft): Promise<void>;
  enqueueBatch(tx: TransactionContext, drafts: readonly TransactionalNotificationDraft[]): Promise<void>;
  /** Marks pending `EVENT_REMINDER_1H` rows for a cancelled event as failed so they are never dispatched. */
  cancelPendingEventReminders?(tx: TransactionContext, eventId: string): Promise<number>;
}

export type OutboxRecordStatus = 'PENDIENTE' | 'EN_PROCESO' | 'ENVIADO' | 'FALLIDO';

export interface NotificationOutboxScrubRow {
  status: OutboxRecordStatus;
  destination: string | null;
  subject: string;
  content: string;
  payload: unknown;
  lastError: string | null;
}

export interface NotificationOutboxScrubResult {
  status: OutboxRecordStatus;
  destination: null;
  subject: string;
  content: string;
  payload: unknown;
  lastError: string | null;
}

export type NotificationOutboxScrubber = (row: NotificationOutboxScrubRow) => NotificationOutboxScrubResult;

export interface UserExportInAppNotificationRow {
  id: string;
  title: string;
  message: string;
  type: string;
  isRead: boolean;
  readAt: Date | null;
  linkUrl: string | null;
  createdAt: Date;
}

/**
 * Port preserving notifications module exclusive ownership of `in_app_notifications`
 * and `notification_outbox` for ARCO data export and user anonymization scrubbing.
 */
export interface INotificationUserLifecyclePort {
  scrubAndDeleteUserNotificationsInTx(
    tx: TransactionContext,
    userId: string,
    scrubber: NotificationOutboxScrubber,
  ): Promise<void>;
  findUserNotificationsForExport(
    userId: string,
    tx?: TransactionContext,
  ): Promise<UserExportInAppNotificationRow[]>;
}

/** Thrown when an idempotency key exists in only one tray or a batch contains conflicting definitions. */
export class OutboxPartialIdempotencyException extends ConflictException {
  constructor(key: string, detail?: string) {
    super(detail ?? `Inconsistencia de idempotencia parcial entre bandejas para la clave '${key}'.`);
  }
}

export function sha256Short(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export function buildNotificationIdempotencyKey(params: {
  eventType: OutboxEventType;
  scopeId: string;
  recipientId: string;
  discriminant: string;
}): string {
  const eventType = params.eventType.trim();
  const scopeId = params.scopeId.trim();
  const recipientId = params.recipientId.trim();
  const discriminant = params.discriminant.trim();
  if (!eventType || !scopeId || !recipientId || !discriminant) {
    throw new Error('All idempotency key components must be non-empty strings.');
  }
  return `mc:v1:${eventType}:${scopeId}:${recipientId}:${discriminant}`;
}

import { Prisma, type PrismaClient } from '@prisma/client';
import {
  OutboxPartialIdempotencyException,
  type INotificationUserLifecyclePort,
  type ITransactionalOutboxWriter,
  type NotificationOutboxScrubber,
  type OutboxRecordStatus,
  type TransactionalNotificationDraft,
  type UserExportInAppNotificationRow,
} from '../application/outbox';
import type { TransactionContext } from '../application/unit-of-work';
import { getCurrentTraceparent } from '../utils/request-context';
import { runInPrismaTransaction, unwrapTransactionClient } from './prisma-transaction';

const DEFAULT_OUTBOX_MAX_RETRIES = 5;

function validateDraft(draft: TransactionalNotificationDraft): TransactionalNotificationDraft {
  const recipientId = draft.recipientId?.trim();
  const eventType = draft.eventType?.trim();
  const idempotencyKey = draft.idempotencyKey?.trim();
  if (!recipientId || !eventType || !idempotencyKey) {
    throw new Error('Transactional notification draft requires non-empty recipientId, eventType, and idempotencyKey.');
  }
  return {
    ...draft,
    recipientId,
    eventType: eventType as TransactionalNotificationDraft['eventType'],
    idempotencyKey,
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function normalizedDraftSignature(d: TransactionalNotificationDraft): string {
  const createInApp = d.createInApp !== false;
  const createOutbox = d.createOutbox !== false;
  const channel = d.channel ?? (d.email ? 'EMAIL' : 'IN_APP');
  const destination = channel === 'EMAIL' ? (d.email ?? null) : null;
  const defaultPayload = {
    ...(d.linkUrl !== undefined ? { linkUrl: d.linkUrl } : {}),
    ...(d.notificationType ? { type: d.notificationType } : {}),
    eventType: d.eventType,
  };

  return canonicalJson({
    recipientId: d.recipientId,
    eventType: d.eventType,
    createInApp,
    createOutbox,
    channel,
    email: d.email ?? null,
    destination,
    title: d.title,
    message: d.message,
    notificationType: d.notificationType ?? 'INFO',
    linkUrl: d.linkUrl ?? null,
    maxRetries: d.maxRetries ?? DEFAULT_OUTBOX_MAX_RETRIES,
    nextRetryAt: d.nextRetryAt ? d.nextRetryAt.toISOString() : null,
    traceparent: d.traceparent ?? getCurrentTraceparent() ?? null,
    payload: d.payload ?? defaultPayload,
  });
}

function deduplicateBatch(drafts: readonly TransactionalNotificationDraft[]): TransactionalNotificationDraft[] {
  const byKey = new Map<string, { draft: TransactionalNotificationDraft; signature: string }>();
  for (const raw of drafts) {
    const validated = validateDraft(raw);
    const signature = normalizedDraftSignature(validated);
    const existing = byKey.get(validated.idempotencyKey);
    if (!existing) {
      byKey.set(validated.idempotencyKey, { draft: validated, signature });
      continue;
    }
    if (existing.signature !== signature) {
      throw new OutboxPartialIdempotencyException(
        validated.idempotencyKey,
        `Conflicto de idempotencia en el lote para la clave '${validated.idempotencyKey}': configuraciones o cargas útiles incompatibles.`,
      );
    }
  }
  return [...byKey.values()]
    .map((entry) => entry.draft)
    .sort((a, b) => a.idempotencyKey.localeCompare(b.idempotencyKey));
}

/**
 * Infrastructure transactional writer for `events_schema.in_app_notifications`
 * and `events_schema.notification_outbox`.
 *
 * Guarantees:
 * - Requires an active `TransactionContext` backed by the private WeakMap registry.
 * - Executes all queries on the caller's exact `Prisma.TransactionClient`.
 * - Rejects incompatible duplicate keys within the same batch before hitting PostgreSQL.
 * - Enforces cross-table idempotency consistency: partial presence in only one table or
 *   partial concurrent insert triggers an exception and rolls back the entire transaction.
 */
export class PrismaTransactionalOutboxWriter
  implements ITransactionalOutboxWriter, INotificationUserLifecyclePort
{
  constructor(private readonly prisma: PrismaClient) {}

  async enqueue(tx: TransactionContext, draft: TransactionalNotificationDraft): Promise<void> {
    await this.enqueueBatch(tx, [draft]);
  }

  async enqueueBatch(tx: TransactionContext, drafts: readonly TransactionalNotificationDraft[]): Promise<void> {
    // Always verify active TransactionContext first even when batch is empty.
    const db = unwrapTransactionClient<Prisma.TransactionClient>(tx);
    if (drafts.length === 0) {
      return;
    }

    const normalized = deduplicateBatch(drafts);
    const inAppDrafts = normalized.filter((d) => d.createInApp !== false);
    const outboxDrafts = normalized.filter((d) => d.createOutbox !== false);
    const dualDrafts = normalized.filter((d) => d.createInApp !== false && d.createOutbox !== false);

    const inAppKeys = inAppDrafts.map((d) => d.idempotencyKey);
    const outboxKeys = outboxDrafts.map((d) => d.idempotencyKey);

    const [existingInAppRows, existingOutboxRows] = await Promise.all([
      inAppKeys.length > 0
        ? db.inAppNotification.findMany({
            where: { idempotencyKey: { in: inAppKeys } },
            select: { idempotencyKey: true },
          })
        : Promise.resolve([]),
      outboxKeys.length > 0
        ? db.notificationOutbox.findMany({
            where: { idempotencyKey: { in: outboxKeys } },
            select: { idempotencyKey: true },
          })
        : Promise.resolve([]),
    ]);

    const existingInAppSet = new Set(
      existingInAppRows.map((row) => row.idempotencyKey).filter((k): k is string => Boolean(k)),
    );
    const existingOutboxSet = new Set(
      existingOutboxRows.map((row) => row.idempotencyKey).filter((k): k is string => Boolean(k)),
    );

    for (const dual of dualDrafts) {
      const hasInApp = existingInAppSet.has(dual.idempotencyKey);
      const hasOutbox = existingOutboxSet.has(dual.idempotencyKey);
      if (hasInApp !== hasOutbox) {
        throw new OutboxPartialIdempotencyException(dual.idempotencyKey);
      }
    }

    const inAppToInsert = inAppDrafts
      .filter((d) => !existingInAppSet.has(d.idempotencyKey))
      .map((d) => ({
        userId: d.recipientId,
        idempotencyKey: d.idempotencyKey,
        title: d.title,
        message: d.message,
        type: d.notificationType ?? 'INFO',
        linkUrl: d.linkUrl ?? null,
      }));

    const outboxToInsert = outboxDrafts
      .filter((d) => !existingOutboxSet.has(d.idempotencyKey))
      .map((d) => {
        const channel = d.channel ?? (d.email ? 'EMAIL' : 'IN_APP');
        return {
          recipientId: d.recipientId,
          eventType: d.eventType,
          idempotencyKey: d.idempotencyKey,
          channel,
          destination: channel === 'EMAIL' ? (d.email ?? null) : null,
          subject: d.title,
          content: d.message,
          payload: (d.payload ?? {
            ...(d.linkUrl !== undefined ? { linkUrl: d.linkUrl } : {}),
            ...(d.notificationType ? { type: d.notificationType } : {}),
            eventType: d.eventType,
          }) as Prisma.InputJsonValue,
          maxRetries: d.maxRetries ?? DEFAULT_OUTBOX_MAX_RETRIES,
          nextRetryAt: d.nextRetryAt ?? null,
          traceparent: d.traceparent ?? getCurrentTraceparent() ?? null,
        };
      });

    if (inAppToInsert.length > 0) {
      const createdInApp = await db.inAppNotification.createMany({ data: inAppToInsert });
      if (createdInApp.count !== inAppToInsert.length) {
        throw new OutboxPartialIdempotencyException(inAppToInsert[0]!.idempotencyKey);
      }
    }

    if (outboxToInsert.length > 0) {
      const createdOutbox = await db.notificationOutbox.createMany({ data: outboxToInsert });
      if (createdOutbox.count !== outboxToInsert.length) {
        throw new OutboxPartialIdempotencyException(outboxToInsert[0]!.idempotencyKey);
      }
    }

    const dualKeysToVerify = dualDrafts
      .filter((d) => !existingInAppSet.has(d.idempotencyKey))
      .map((d) => d.idempotencyKey);

    if (dualKeysToVerify.length > 0) {
      const [verifiedInAppCount, verifiedOutboxCount] = await Promise.all([
        db.inAppNotification.count({ where: { idempotencyKey: { in: dualKeysToVerify } } }),
        db.notificationOutbox.count({ where: { idempotencyKey: { in: dualKeysToVerify } } }),
      ]);
      if (
        verifiedInAppCount !== dualKeysToVerify.length ||
        verifiedOutboxCount !== dualKeysToVerify.length
      ) {
        throw new OutboxPartialIdempotencyException(dualKeysToVerify[0]!);
      }
    }
  }

  async cancelPendingEventReminders(tx: TransactionContext, eventId: string): Promise<number> {
    const db = unwrapTransactionClient<Prisma.TransactionClient>(tx);
    const affected = await db.$executeRaw(Prisma.sql`
      UPDATE "events_schema"."notification_outbox"
      SET
        "status" = 'FALLIDO'::"events_schema"."OutboxStatus",
        "last_error" = 'EVENT_CANCELLED',
        "next_retry_at" = NULL,
        "locked_until" = NULL,
        "locked_by" = NULL,
        "claim_token" = NULL,
        "processed_at" = NOW()
      WHERE "event_type" = 'EVENT_REMINDER_1H'
        AND "status" = 'PENDIENTE'::"events_schema"."OutboxStatus"
        AND "payload"->>'eventId' = ${eventId}
    `);
    return Number(affected);
  }

  async scrubAndDeleteUserNotificationsInTx(
    tx: TransactionContext,
    userId: string,
    scrubber: NotificationOutboxScrubber,
  ): Promise<void> {
    const db = unwrapTransactionClient<Prisma.TransactionClient>(tx);

    await db.inAppNotification.deleteMany({ where: { userId } });

    const outboxRows = await db.$queryRaw<
      Array<{
        id: string;
        status: OutboxRecordStatus;
        destination: string | null;
        subject: string;
        content: string;
        payload: Prisma.JsonValue | null;
        lastError: string | null;
      }>
    >`
      SELECT
        "id",
        "status"::text AS "status",
        "destination",
        "subject",
        "content",
        "payload",
        "last_error" AS "lastError"
      FROM events_schema.notification_outbox
      WHERE "recipient_id" = ${userId}
      ORDER BY "id"
      FOR UPDATE
    `;

    for (const row of outboxRows) {
      const scrubbed = scrubber(row);
      await db.notificationOutbox.update({
        where: { id: row.id },
        data: {
          status: scrubbed.status,
          destination: null,
          lockedUntil: null,
          lockedBy: null,
          claimToken: null,
          subject: scrubbed.subject,
          content: scrubbed.content,
          ...(scrubbed.payload !== null && scrubbed.payload !== undefined
            ? { payload: scrubbed.payload as Prisma.InputJsonValue }
            : {}),
          lastError: scrubbed.lastError,
        },
      });
    }
  }

  async findUserNotificationsForExport(
    userId: string,
    tx?: TransactionContext,
  ): Promise<UserExportInAppNotificationRow[]> {
    return runInPrismaTransaction(this.prisma, tx, (db) =>
      db.inAppNotification.findMany({
        where: { userId },
        select: {
          id: true,
          title: true,
          message: true,
          type: true,
          isRead: true,
          readAt: true,
          linkUrl: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }
}

export function createPrismaTransactionalOutboxWriter(prisma: PrismaClient): PrismaTransactionalOutboxWriter {
  return new PrismaTransactionalOutboxWriter(prisma);
}

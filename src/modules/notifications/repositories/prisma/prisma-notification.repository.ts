import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { Prisma, type PrismaClient } from '@prisma/client';
import { getCurrentTraceparent } from '../../../../shared/utils/request-context';
import type { InAppNotificationDTO } from '../../models/dto/response/notification.response.dto';
import { OutboxRetryPolicy, sanitizeOutboxErrorMessage } from '../../services/outbox-retry-policy';
import {
  DEFAULT_OUTBOX_LEASE_MS,
  type INotificationRepository,
  type MarkOutboxFailedOptions,
  type OutboxMessage,
  type RecoverExpiredLeasesOptions,
  type RecoveredOutboxLease,
} from '../notification.repository';

const DEFAULT_STATEMENT_TIMEOUT_MS = 5_000;

export function generateDefaultOutboxWorkerId(): string {
  return `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

export interface PrismaNotificationRepositoryOptions {
  leaseDurationMs?: number;
  statementTimeoutMs?: number;
  workerId?: string;
  /** Optional clock override reserved exclusively for deterministic clock-driven tests. */
  clock?: () => Date;
}

interface OutboxRowProjection {
  id: string;
  recipientId: string;
  eventType: string;
  idempotencyKey: string | null;
  channel: string;
  destination: string | null;
  subject: string;
  content: string;
  payload: Prisma.JsonValue | null;
  retryCount: number;
  maxRetries: number;
  status: OutboxMessage['status'];
  lockedBy: string | null;
  lockedUntil: Date | null;
  claimToken: string | null;
  nextRetryAt: Date | null;
  traceparent: string | null;
  createdAt: Date;
}

export class PrismaNotificationRepository implements INotificationRepository {
  private readonly leaseDurationMs: number;
  private readonly statementTimeoutMs: number;
  private readonly workerId: string;
  private readonly clockOverride?: () => Date;

  constructor(
    private readonly prisma: PrismaClient,
    options: PrismaNotificationRepositoryOptions = {},
  ) {
    this.leaseDurationMs = Math.max(1, Math.trunc(options.leaseDurationMs ?? DEFAULT_OUTBOX_LEASE_MS));
    this.statementTimeoutMs = Math.max(500, Math.trunc(options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS));
    this.workerId = options.workerId?.trim() || generateDefaultOutboxWorkerId();
    this.clockOverride = options.clock;
  }

  getWorkerId(): string {
    return this.workerId;
  }

  private resolveClockOverride(): Date | null {
    return this.clockOverride ? this.clockOverride() : null;
  }

  private pgNowExpr(clockOverride: Date | null): Prisma.Sql {
    return Prisma.sql`COALESCE(CAST(${clockOverride} AS TIMESTAMP(3)), (NOW() AT TIME ZONE 'UTC')::timestamp(3))`;
  }

  private async runTimedTx<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(this.statementTimeoutMs)}, true)`;
        return fn(tx);
      },
      { maxWait: this.statementTimeoutMs, timeout: this.statementTimeoutMs },
    );
  }

  async findUserNotifications(userId: string): Promise<InAppNotificationDTO[]> {
    const rows = await this.prisma.inAppNotification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return rows.map((r) => ({
      id: r.id,
      userId: r.userId,
      title: r.title,
      message: r.message,
      type: r.type,
      isRead: r.isRead,
      readAt: r.readAt?.toISOString() ?? null,
      linkUrl: r.linkUrl,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async countUnread(userId: string): Promise<number> {
    return this.prisma.inAppNotification.count({
      where: { userId, isRead: false },
    });
  }

  async markAsRead(notificationId: string, userId: string): Promise<boolean> {
    const res = await this.prisma.inAppNotification.updateMany({
      where: { id: notificationId, userId, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    if (res.count > 0) {
      return true;
    }
    // Preserve the original `readAt` timestamp on repeated idempotent mark-as-read calls.
    return (await this.prisma.inAppNotification.count({ where: { id: notificationId, userId } })) > 0;
  }

  async markAllAsRead(userId: string): Promise<number> {
    const res = await this.prisma.inAppNotification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    return res.count;
  }

  async createInAppNotification(data: {
    userId: string;
    title: string;
    message: string;
    type?: string;
    linkUrl?: string;
  }): Promise<void> {
    await this.prisma.inAppNotification.create({
      data: {
        userId: data.userId,
        title: data.title,
        message: data.message,
        type: data.type ?? 'INFO',
        linkUrl: data.linkUrl ?? null,
      },
    });
  }

  async createOutboxMessage(data: {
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
  }): Promise<void> {
    await this.prisma.notificationOutbox.create({
      data: {
        recipientId: data.recipientId,
        eventType: data.eventType ?? 'GENERIC_NOTIFICATION',
        ...(data.idempotencyKey ? { idempotencyKey: data.idempotencyKey } : {}),
        channel: data.channel ?? 'EMAIL',
        destination: data.destination ?? null,
        subject: data.subject,
        content: data.content,
        payload: (data.payload ?? {}) as Prisma.InputJsonValue,
        maxRetries: data.maxRetries ?? 5,
        traceparent: data.traceparent ?? getCurrentTraceparent() ?? null,
      },
    });
  }

  async findPendingOutboxMessages(limit = 10, workerId = this.workerId): Promise<OutboxMessage[]> {
    const effectiveWorkerId = workerId.trim();
    if (!effectiveWorkerId) {
      return [];
    }

    const safeLimit = Math.max(1, Math.min(20, Math.trunc(limit)));
    const clockOverride = this.resolveClockOverride();
    const pgNow = this.pgNowExpr(clockOverride);
    const leaseMs = this.leaseDurationMs;

    const rows = await this.runTimedTx((tx) =>
      tx.$queryRaw<OutboxRowProjection[]>`
        WITH candidate_rows AS (
          SELECT o."id"
          FROM events_schema.notification_outbox AS o
          WHERE o."status" = 'PENDIENTE'::"events_schema"."OutboxStatus"
            AND (o."next_retry_at" IS NULL OR o."next_retry_at" <= ${pgNow})
            AND o."retry_count" < o."max_retries"
            AND (o."channel" <> 'EMAIL' OR o."destination" IS NOT NULL)
            AND NOT EXISTS (
              SELECT 1
              FROM auth_schema.users AS u
              WHERE u."id" = o."recipient_id"
                AND (
                  u."is_active" = false
                  OR u."email" = CONCAT('anonymized_', u."id", '@anonymized.invalid')
                )
            )
          ORDER BY COALESCE(o."next_retry_at", o."created_at") ASC, o."created_at" ASC
          LIMIT CAST(${safeLimit} AS INTEGER)
          FOR UPDATE OF o SKIP LOCKED
        )
        UPDATE events_schema.notification_outbox AS o
        SET "status" = 'EN_PROCESO'::"events_schema"."OutboxStatus",
            "locked_by" = CAST(${effectiveWorkerId} AS TEXT),
            "locked_until" = ${pgNow} + (CAST(${leaseMs} AS DOUBLE PRECISION) * INTERVAL '1 millisecond'),
            "claim_token" = gen_random_uuid()::text
        FROM candidate_rows
        WHERE o."id" = candidate_rows."id"
        RETURNING
          o."id",
          o."recipient_id" AS "recipientId",
          o."event_type" AS "eventType",
          o."idempotency_key" AS "idempotencyKey",
          o."channel",
          o."destination",
          o."subject",
          o."content",
          o."payload",
          o."retry_count" AS "retryCount",
          o."max_retries" AS "maxRetries",
          o."status"::text AS "status",
          o."locked_by" AS "lockedBy",
          o."locked_until" AS "lockedUntil",
          o."claim_token" AS "claimToken",
          o."next_retry_at" AS "nextRetryAt",
          o."traceparent",
          o."created_at" AS "createdAt"
      `,
    );

    return rows.map((r) => this.mapRowToOutboxMessage(r));
  }

  async renewOutboxLeases(
    entries: ReadonlyArray<{ id: string; claimToken: string }>,
    workerId = this.workerId,
  ): Promise<string[]> {
    const effectiveWorkerId = workerId.trim();
    if (!effectiveWorkerId || entries.length === 0) {
      return [];
    }

    const deduped = new Map<string, string>();
    for (const entry of entries) {
      const id = entry.id.trim();
      const token = entry.claimToken.trim();
      if (id && token) {
        deduped.set(id, token);
      }
    }
    if (deduped.size === 0) {
      return [];
    }

    const sortedEntries = [...deduped.entries()].sort(([a], [b]) => a.localeCompare(b));
    const valueTuples = Prisma.join(
      sortedEntries.map(([id, claimToken]) => Prisma.sql`(CAST(${id} AS TEXT), CAST(${claimToken} AS TEXT))`),
    );

    const clockOverride = this.resolveClockOverride();
    const pgNow = this.pgNowExpr(clockOverride);
    const leaseMs = this.leaseDurationMs;

    const renewed = await this.runTimedTx((tx) =>
      tx.$queryRaw<Array<{ id: string }>>`
        WITH expected(id, claim_token) AS (
          VALUES ${valueTuples}
        ),
        locked_candidates AS (
          SELECT o."id", e.claim_token
          FROM events_schema.notification_outbox AS o
          INNER JOIN expected AS e ON e.id = o."id"
          WHERE o."status" = 'EN_PROCESO'::"events_schema"."OutboxStatus"
            AND o."locked_by" IS NOT NULL
            AND o."locked_by" = CAST(${effectiveWorkerId} AS TEXT)
            AND o."claim_token" IS NOT NULL
            AND o."claim_token" = e.claim_token
            AND o."locked_until" IS NOT NULL
            AND o."locked_until" > ${pgNow}
            AND NOT EXISTS (
              SELECT 1
              FROM auth_schema.users AS u
              WHERE u."id" = o."recipient_id"
                AND (
                  u."is_active" = false
                  OR u."email" = CONCAT('anonymized_', u."id", '@anonymized.invalid')
                )
            )
          ORDER BY o."id" ASC
          FOR UPDATE OF o SKIP LOCKED
        )
        UPDATE events_schema.notification_outbox AS o
        SET "locked_until" = ${pgNow} + (CAST(${leaseMs} AS DOUBLE PRECISION) * INTERVAL '1 millisecond')
        FROM locked_candidates AS c
        WHERE o."id" = c."id"
          AND o."status" = 'EN_PROCESO'::"events_schema"."OutboxStatus"
          AND o."locked_by" IS NOT NULL
          AND o."locked_by" = CAST(${effectiveWorkerId} AS TEXT)
          AND o."claim_token" IS NOT NULL
          AND o."claim_token" = c.claim_token
          AND o."locked_until" IS NOT NULL
          AND o."locked_until" > ${pgNow}
        RETURNING o."id"
      `,
    );

    return renewed.map((row) => row.id);
  }

  async recoverExpiredOutboxLeases(options: RecoverExpiredLeasesOptions = {}): Promise<RecoveredOutboxLease[]> {
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 20)));
    const retryPolicy = options.retryPolicy ?? new OutboxRetryPolicy();
    const clockOverride = this.resolveClockOverride();
    const pgNow = this.pgNowExpr(clockOverride);

    return this.runTimedTx(async (tx) => {
      const expiredRows = await tx.$queryRaw<
        Array<{
          id: string;
          eventType: string;
          channel: string;
          destination: string | null;
          retryCount: number;
          maxRetries: number;
          lastError: string | null;
          isBlocked: boolean;
        }>
      >`
        SELECT
          o."id",
          o."event_type" AS "eventType",
          o."channel",
          o."destination",
          o."retry_count" AS "retryCount",
          o."max_retries" AS "maxRetries",
          o."last_error" AS "lastError",
          EXISTS (
            SELECT 1
            FROM auth_schema.users AS u
            WHERE u."id" = o."recipient_id"
              AND (
                u."is_active" = false
                OR u."email" = CONCAT('anonymized_', u."id", '@anonymized.invalid')
              )
          ) AS "isBlocked"
        FROM events_schema.notification_outbox AS o
        WHERE o."status" = 'EN_PROCESO'::"events_schema"."OutboxStatus"
          AND (o."locked_until" IS NULL OR o."locked_until" <= ${pgNow})
        ORDER BY o."locked_until" ASC NULLS FIRST, o."created_at" ASC
        LIMIT CAST(${safeLimit} AS INTEGER)
        FOR UPDATE OF o SKIP LOCKED
      `;

      if (expiredRows.length === 0) {
        return [];
      }

      const reasonsById = new Map<string, RecoveredOutboxLease['reason']>();
      const updatesSql = Prisma.join(
        expiredRows.map((row) => {
          if (row.isBlocked) {
            reasonsById.set(row.id, 'recipient_anonymized');
            return Prisma.sql`(
              CAST(${row.id} AS TEXT),
              'FALLIDO'::"events_schema"."OutboxStatus",
              CAST(${row.retryCount} AS INTEGER),
              CAST(NULL AS DOUBLE PRECISION),
              CAST('Canceled due to user anonymization' AS TEXT),
              true
            )`;
          }

          if (row.channel === 'EMAIL' && !row.destination) {
            reasonsById.set(row.id, 'missing_destination');
            return Prisma.sql`(
              CAST(${row.id} AS TEXT),
              'FALLIDO'::"events_schema"."OutboxStatus",
              CAST(${row.retryCount + 1} AS INTEGER),
              CAST(NULL AS DOUBLE PRECISION),
              CAST('Missing destination address for EMAIL outbox channel' AS TEXT),
              true
            )`;
          }

          reasonsById.set(row.id, 'lease_expired');
          const evaluation = retryPolicy.evaluateFailure({
            previousRetryCount: row.retryCount,
            maxRetries: row.maxRetries,
            error: new Error(row.lastError?.trim() || 'Lease expired before delivery confirmation'),
            fallbackMessage: 'Lease expired before delivery confirmation',
          });

          return Prisma.sql`(
            CAST(${row.id} AS TEXT),
            CAST(${evaluation.status} AS "events_schema"."OutboxStatus"),
            CAST(${evaluation.newRetryCount} AS INTEGER),
            CAST(${evaluation.delayMs} AS DOUBLE PRECISION),
            CAST(${evaluation.sanitizedError} AS TEXT),
            false
          )`;
        }),
      );

      const updatedRows = await tx.$queryRaw<
        Array<{
          id: string;
          eventType: string;
          status: 'PENDIENTE' | 'FALLIDO';
          retryCount: number;
          nextRetryAt: Date | null;
        }>
      >`
        UPDATE events_schema.notification_outbox AS o
        SET "status" = v."status"::"events_schema"."OutboxStatus",
            "retry_count" = v."retryCount"::integer,
            "next_retry_at" = CASE
              WHEN v."delayMs" IS NULL THEN NULL
              ELSE ${pgNow} + (v."delayMs"::double precision * INTERVAL '1 millisecond')
            END,
            "last_error" = v."lastError"::text,
            "destination" = CASE WHEN v."clearDestination"::boolean THEN NULL ELSE o."destination" END,
            "locked_by" = NULL,
            "locked_until" = NULL,
            "claim_token" = NULL
        FROM (
          VALUES ${updatesSql}
        ) AS v("id", "status", "retryCount", "delayMs", "lastError", "clearDestination")
        WHERE o."id" = v."id"
          AND o."status" = 'EN_PROCESO'::"events_schema"."OutboxStatus"
          AND (o."locked_until" IS NULL OR o."locked_until" <= ${pgNow})
        RETURNING
          o."id",
          o."event_type" AS "eventType",
          o."status"::text AS "status",
          o."retry_count" AS "retryCount",
          o."next_retry_at" AS "nextRetryAt"
      `;

      return updatedRows.map((row) => ({
        id: row.id,
        eventType: row.eventType,
        status: row.status,
        retryCount: row.retryCount,
        nextRetryAt: row.nextRetryAt,
        reason: reasonsById.get(row.id) ?? 'lease_expired',
      }));
    });
  }

  async claimOutboxMessageForDelivery(
    id: string,
    expectedClaimToken?: string,
    workerId = this.workerId,
  ): Promise<OutboxMessage | null> {
    const effectiveWorkerId = workerId.trim();
    if (!effectiveWorkerId) {
      return null;
    }

    const clockOverride = this.resolveClockOverride();
    const pgNow = this.pgNowExpr(clockOverride);
    const leaseMs = this.leaseDurationMs;

    return this.runTimedTx(async (tx) => {
      const locked = await tx.$queryRaw<
        Array<
          OutboxRowProjection & {
            isLeaseActive: boolean;
            isEligibleRetryTime: boolean;
          }
        >
      >`
        SELECT
          o."id",
          o."recipient_id" AS "recipientId",
          o."event_type" AS "eventType",
          o."idempotency_key" AS "idempotencyKey",
          o."channel",
          o."destination",
          o."subject",
          o."content",
          o."payload",
          o."retry_count" AS "retryCount",
          o."max_retries" AS "maxRetries",
          o."status"::text AS "status",
          o."locked_by" AS "lockedBy",
          o."locked_until" AS "lockedUntil",
          o."claim_token" AS "claimToken",
          o."next_retry_at" AS "nextRetryAt",
          o."traceparent",
          o."created_at" AS "createdAt",
          (o."locked_until" IS NOT NULL AND o."locked_until" > ${pgNow}) AS "isLeaseActive",
          (o."next_retry_at" IS NULL OR o."next_retry_at" <= ${pgNow}) AS "isEligibleRetryTime"
        FROM events_schema.notification_outbox AS o
        WHERE o."id" = ${id}
        FOR UPDATE
      `;

      const row = locked[0];
      if (
        !row ||
        (row.status !== 'PENDIENTE' && row.status !== 'EN_PROCESO') ||
        row.retryCount >= row.maxRetries ||
        (row.channel === 'EMAIL' && !row.destination)
      ) {
        return null;
      }

      const recipient = await tx.user.findUnique({
        where: { id: row.recipientId },
        select: { id: true, email: true, isActive: true },
      });
      if (
        recipient &&
        (!recipient.isActive || recipient.email === `anonymized_${recipient.id}@anonymized.invalid`)
      ) {
        await tx.notificationOutbox.update({
          where: { id: row.id },
          data: {
            status: 'FALLIDO',
            destination: null,
            lockedBy: null,
            lockedUntil: null,
            claimToken: null,
            nextRetryAt: null,
            lastError: 'Canceled due to user anonymization',
          },
        });
        return null;
      }

      if (expectedClaimToken !== undefined) {
        const expectedToken = expectedClaimToken.trim();
        // Strict fencing: refuse to continue or refresh if lease expired, lockedBy differs/is NULL, or token changed.
        if (
          !expectedToken ||
          row.status !== 'EN_PROCESO' ||
          row.lockedBy === null ||
          row.lockedBy !== effectiveWorkerId ||
          row.claimToken === null ||
          row.claimToken !== expectedToken ||
          !row.isLeaseActive
        ) {
          return null;
        }

        const refreshed = await tx.$queryRaw<Array<{ lockedUntil: Date }>>`
          UPDATE events_schema.notification_outbox
          SET "locked_until" = ${pgNow} + (CAST(${leaseMs} AS DOUBLE PRECISION) * INTERVAL '1 millisecond')
          WHERE "id" = ${row.id}
          RETURNING "locked_until" AS "lockedUntil"
        `;

        return this.mapRowToOutboxMessage({
          ...row,
          status: 'EN_PROCESO',
          lockedBy: effectiveWorkerId,
          lockedUntil: refreshed[0]?.lockedUntil ?? row.lockedUntil,
          claimToken: expectedToken,
        });
      }

      // Direct non-fenced call may claim only eligible PENDIENTE rows (expired EN_PROCESO belongs exclusively to the sweeper).
      if (row.status !== 'PENDIENTE' || !row.isEligibleRetryTime) {
        return null;
      }

      const freshToken = randomUUID();
      const claimed = await tx.$queryRaw<Array<{ lockedUntil: Date }>>`
        UPDATE events_schema.notification_outbox
        SET "status" = 'EN_PROCESO'::"events_schema"."OutboxStatus",
            "locked_by" = CAST(${effectiveWorkerId} AS TEXT),
            "locked_until" = ${pgNow} + (CAST(${leaseMs} AS DOUBLE PRECISION) * INTERVAL '1 millisecond'),
            "claim_token" = CAST(${freshToken} AS TEXT)
        WHERE "id" = ${row.id}
        RETURNING "locked_until" AS "lockedUntil"
      `;

      return this.mapRowToOutboxMessage({
        ...row,
        status: 'EN_PROCESO',
        lockedBy: effectiveWorkerId,
        lockedUntil: claimed[0]?.lockedUntil ?? null,
        claimToken: freshToken,
      });
    });
  }

  async markOutboxProcessed(id: string, claimToken?: string, workerId = this.workerId): Promise<boolean> {
    const fencedToken = claimToken?.trim();
    const effectiveWorkerId = workerId.trim();
    if (!fencedToken || !effectiveWorkerId) {
      return false;
    }

    const clockOverride = this.resolveClockOverride();
    const pgNow = this.pgNowExpr(clockOverride);

    const updatedCount = await this.runTimedTx((tx) =>
      tx.$executeRaw`
        UPDATE events_schema.notification_outbox AS o
        SET "status" = 'ENVIADO'::"events_schema"."OutboxStatus",
            "processed_at" = ${pgNow},
            "locked_by" = NULL,
            "locked_until" = NULL,
            "claim_token" = NULL,
            "next_retry_at" = NULL
        WHERE o."id" = ${id}
          AND o."status" = 'EN_PROCESO'::"events_schema"."OutboxStatus"
          AND o."locked_by" IS NOT NULL
          AND o."locked_by" = CAST(${effectiveWorkerId} AS TEXT)
          AND o."claim_token" IS NOT NULL
          AND o."claim_token" = CAST(${fencedToken} AS TEXT)
          AND o."locked_until" IS NOT NULL
          AND o."locked_until" > ${pgNow}
          AND (o."channel" <> 'EMAIL' OR o."destination" IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1
            FROM auth_schema.users AS u
            WHERE u."id" = o."recipient_id"
              AND (
                u."is_active" = false
                OR u."email" = CONCAT('anonymized_', u."id", '@anonymized.invalid')
              )
          )
      `,
    );

    return updatedCount === 1;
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
    if (!fencedToken || !effectiveWorkerId) {
      return false;
    }

    const sanitizedError = sanitizeOutboxErrorMessage(error);
    const forcePermanent = Boolean(options.forcePermanent);
    const delayMs =
      !forcePermanent && typeof options.delayMs === 'number' && Number.isFinite(options.delayMs) && options.delayMs >= 0
        ? Math.trunc(options.delayMs)
        : null;

    const clockOverride = this.resolveClockOverride();
    const pgNow = this.pgNowExpr(clockOverride);

    const updatedCount = await this.runTimedTx((tx) =>
      tx.$executeRaw`
        UPDATE events_schema.notification_outbox AS o
        SET "retry_count" = o."retry_count" + 1,
            "status" = CASE
              WHEN CAST(${forcePermanent} AS BOOLEAN) OR o."retry_count" + 1 >= o."max_retries"
                THEN 'FALLIDO'::"events_schema"."OutboxStatus"
              ELSE 'PENDIENTE'::"events_schema"."OutboxStatus"
            END,
            "next_retry_at" = CASE
              WHEN CAST(${forcePermanent} AS BOOLEAN) OR o."retry_count" + 1 >= o."max_retries"
                THEN NULL
              WHEN CAST(${delayMs} AS DOUBLE PRECISION) IS NULL
                THEN NULL
              ELSE ${pgNow} + (CAST(${delayMs} AS DOUBLE PRECISION) * INTERVAL '1 millisecond')
            END,
            "last_error" = ${sanitizedError},
            "locked_by" = NULL,
            "locked_until" = NULL,
            "claim_token" = NULL
        WHERE o."id" = ${id}
          AND o."status" = 'EN_PROCESO'::"events_schema"."OutboxStatus"
          AND o."locked_by" IS NOT NULL
          AND o."locked_by" = CAST(${effectiveWorkerId} AS TEXT)
          AND o."claim_token" IS NOT NULL
          AND o."claim_token" = CAST(${fencedToken} AS TEXT)
          AND o."locked_until" IS NOT NULL
          AND o."locked_until" > ${pgNow}
          AND (o."channel" <> 'EMAIL' OR o."destination" IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1
            FROM auth_schema.users AS u
            WHERE u."id" = o."recipient_id"
              AND (
                u."is_active" = false
                OR u."email" = CONCAT('anonymized_', u."id", '@anonymized.invalid')
              )
          )
      `,
    );

    return updatedCount === 1;
  }

  private mapRowToOutboxMessage(r: OutboxRowProjection): OutboxMessage {
    return {
      id: r.id,
      recipientId: r.recipientId,
      eventType: r.eventType,
      idempotencyKey: r.idempotencyKey,
      channel: r.channel,
      destination: r.destination,
      subject: r.subject,
      content: r.content,
      payload: r.payload,
      retryCount: r.retryCount,
      maxRetries: r.maxRetries,
      status: r.status,
      lockedBy: r.lockedBy,
      lockedUntil: r.lockedUntil,
      claimToken: r.claimToken,
      nextRetryAt: r.nextRetryAt,
      traceparent: r.traceparent,
      createdAt: r.createdAt,
    };
  }
}

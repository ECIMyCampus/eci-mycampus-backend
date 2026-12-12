import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { InAppNotificationDTO } from '../../models/dto/response/notification.response.dto';
import {
  DEFAULT_OUTBOX_LEASE_MS,
  type INotificationRepository,
  type OutboxMessage,
} from '../notification.repository';

export interface PrismaNotificationRepositoryOptions {
  leaseDurationMs?: number;
  clock?: () => Date;
}

export class PrismaNotificationRepository implements INotificationRepository {
  private readonly leaseDurationMs: number;
  private readonly clock: () => Date;

  constructor(
    private readonly prisma: PrismaClient,
    options: PrismaNotificationRepositoryOptions = {},
  ) {
    this.leaseDurationMs = Math.max(1, options.leaseDurationMs ?? DEFAULT_OUTBOX_LEASE_MS);
    this.clock = options.clock ?? (() => new Date());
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
      where: { id: notificationId, userId },
      data: { isRead: true, readAt: new Date() },
    });
    return res.count > 0;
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
    payload?: any;
    maxRetries?: number;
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
      },
    });
  }

  async findPendingOutboxMessages(limit = 20): Promise<OutboxMessage[]> {
    const safeLimit = Math.max(1, Math.trunc(limit));
    const now = this.clock();
    const leaseUntil = new Date(now.getTime() + this.leaseDurationMs);

    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        recipientId: string;
        channel: string;
        destination: string | null;
        subject: string;
        content: string;
        payload: Prisma.JsonValue | null;
        retryCount: number;
        maxRetries: number;
        status: OutboxMessage['status'];
        lockedUntil: Date | null;
        claimToken: string | null;
      }>
    >`
      WITH candidate_rows AS (
        SELECT o."id"
        FROM events_schema.notification_outbox AS o
        WHERE (
            o."status" = 'PENDIENTE'::"events_schema"."OutboxStatus"
            OR (
              o."status" = 'EN_PROCESO'::"events_schema"."OutboxStatus"
              AND (o."locked_until" IS NULL OR o."locked_until" <= ${now})
            )
          )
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
        ORDER BY o."created_at" ASC
        LIMIT CAST(${safeLimit} AS INTEGER)
        FOR UPDATE OF o SKIP LOCKED
      )
      UPDATE events_schema.notification_outbox AS o
      SET "status" = 'EN_PROCESO'::"events_schema"."OutboxStatus",
          "locked_until" = ${leaseUntil},
          "claim_token" = gen_random_uuid()::text
      FROM candidate_rows
      WHERE o."id" = candidate_rows."id"
      RETURNING
        o."id",
        o."recipient_id" AS "recipientId",
        o."channel",
        o."destination",
        o."subject",
        o."content",
        o."payload",
        o."retry_count" AS "retryCount",
        o."max_retries" AS "maxRetries",
        o."status"::text AS "status",
        o."locked_until" AS "lockedUntil",
        o."claim_token" AS "claimToken"
    `;

    return rows.map((r) => ({
      id: r.id,
      recipientId: r.recipientId,
      channel: r.channel,
      destination: r.destination,
      subject: r.subject,
      content: r.content,
      payload: r.payload,
      retryCount: r.retryCount,
      maxRetries: r.maxRetries,
      status: r.status,
      lockedUntil: r.lockedUntil,
      claimToken: r.claimToken,
    }));
  }

  async claimOutboxMessageForDelivery(id: string, expectedClaimToken?: string): Promise<OutboxMessage | null> {
    const now = this.clock();
    const leaseUntil = new Date(now.getTime() + this.leaseDurationMs);

    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        Array<{
          id: string;
          recipientId: string;
          channel: string;
          destination: string | null;
          subject: string;
          content: string;
          payload: Prisma.JsonValue | null;
          retryCount: number;
          maxRetries: number;
          status: OutboxMessage['status'];
          lockedUntil: Date | null;
          claimToken: string | null;
        }>
      >`
        SELECT
          "id",
          "recipient_id" AS "recipientId",
          "channel",
          "destination",
          "subject",
          "content",
          "payload",
          "retry_count" AS "retryCount",
          "max_retries" AS "maxRetries",
          "status"::text AS "status",
          "locked_until" AS "lockedUntil",
          "claim_token" AS "claimToken"
        FROM events_schema.notification_outbox
        WHERE "id" = ${id}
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
            lockedUntil: null,
            claimToken: null,
            lastError: 'Canceled due to user anonymization',
          },
        });
        return null;
      }

      if (expectedClaimToken !== undefined) {
        // Fencing check: if another worker recovered an expired lease (new claimToken) or completed it, abort.
        if (row.status !== 'EN_PROCESO' || row.claimToken !== expectedClaimToken) {
          return null;
        }
        await tx.notificationOutbox.update({
          where: { id: row.id },
          data: { lockedUntil: leaseUntil },
        });
        return {
          ...row,
          status: 'EN_PROCESO',
          lockedUntil: leaseUntil,
          claimToken: expectedClaimToken,
        };
      }

      if (row.status === 'EN_PROCESO' && row.lockedUntil !== null && row.lockedUntil > now) {
        return null;
      }

      const freshToken = randomUUID();
      await tx.notificationOutbox.update({
        where: { id: row.id },
        data: {
          status: 'EN_PROCESO',
          lockedUntil: leaseUntil,
          claimToken: freshToken,
        },
      });

      return {
        ...row,
        status: 'EN_PROCESO',
        lockedUntil: leaseUntil,
        claimToken: freshToken,
      };
    });
  }

  async markOutboxProcessed(id: string, claimToken?: string): Promise<boolean> {
    const now = this.clock();
    const fencedToken = claimToken ?? null;
    const updatedCount = await this.prisma.$executeRaw`
      UPDATE events_schema.notification_outbox AS o
      SET "status" = 'ENVIADO'::"events_schema"."OutboxStatus",
          "processed_at" = ${now},
          "locked_until" = NULL,
          "claim_token" = NULL
      WHERE o."id" = ${id}
        AND (
          (
            CAST(${fencedToken} AS TEXT) IS NULL
            AND o."status" IN (
              'PENDIENTE'::"events_schema"."OutboxStatus",
              'EN_PROCESO'::"events_schema"."OutboxStatus"
            )
          )
          OR (
            CAST(${fencedToken} AS TEXT) IS NOT NULL
            AND o."status" = 'EN_PROCESO'::"events_schema"."OutboxStatus"
            AND o."claim_token" = CAST(${fencedToken} AS TEXT)
          )
        )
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
    `;
    return updatedCount === 1;
  }

  async markOutboxFailed(id: string, error: string, claimToken?: string): Promise<boolean> {
    const fencedToken = claimToken ?? null;
    const updatedCount = await this.prisma.$executeRaw`
      UPDATE events_schema.notification_outbox AS o
      SET "retry_count" = o."retry_count" + 1,
          "status" = CASE
            WHEN o."retry_count" + 1 >= o."max_retries" THEN 'FALLIDO'::"events_schema"."OutboxStatus"
            ELSE 'PENDIENTE'::"events_schema"."OutboxStatus"
          END,
          "last_error" = ${error},
          "locked_until" = NULL,
          "claim_token" = NULL
      WHERE o."id" = ${id}
        AND (
          (
            CAST(${fencedToken} AS TEXT) IS NULL
            AND o."status" IN (
              'PENDIENTE'::"events_schema"."OutboxStatus",
              'EN_PROCESO'::"events_schema"."OutboxStatus"
            )
          )
          OR (
            CAST(${fencedToken} AS TEXT) IS NOT NULL
            AND o."status" = 'EN_PROCESO'::"events_schema"."OutboxStatus"
            AND o."claim_token" = CAST(${fencedToken} AS TEXT)
          )
        )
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
    `;
    return updatedCount === 1;
  }
}

import type { Prisma, PrismaClient } from '@prisma/client';
import type { InAppNotificationDTO } from '../../models/dto/response/notification.response.dto';
import type { INotificationRepository, OutboxMessage } from '../notification.repository';

export class PrismaNotificationRepository implements INotificationRepository {
  constructor(private readonly prisma: PrismaClient) {}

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
    channel?: string;
    destination?: string | null;
    subject: string;
    content: string;
    payload?: any;
  }): Promise<void> {
    await this.prisma.notificationOutbox.create({
      data: {
        recipientId: data.recipientId,
        channel: data.channel ?? 'EMAIL',
        destination: data.destination ?? null,
        subject: data.subject,
        content: data.content,
        payload: (data.payload ?? {}) as Prisma.InputJsonValue,
      },
    });
  }

  async findPendingOutboxMessages(limit = 20): Promise<OutboxMessage[]> {
    const safeLimit = Math.max(1, Math.trunc(limit));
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
      }>
    >`
      WITH candidate_rows AS (
        SELECT o."id"
        FROM events_schema.notification_outbox AS o
        WHERE o."status" = 'PENDIENTE'::"events_schema"."OutboxStatus"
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
      SET "status" = 'EN_PROCESO'::"events_schema"."OutboxStatus"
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
        o."status"::text AS "status"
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
    }));
  }

  async claimOutboxMessageForDelivery(id: string): Promise<OutboxMessage | null> {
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
          "status"::text AS "status"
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
            lastError: 'Canceled due to user anonymization',
          },
        });
        return null;
      }

      if (row.status === 'PENDIENTE') {
        await tx.notificationOutbox.update({
          where: { id: row.id },
          data: { status: 'EN_PROCESO' },
        });
      }

      return {
        ...row,
        status: 'EN_PROCESO',
      };
    });
  }

  async markOutboxProcessed(id: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE events_schema.notification_outbox AS o
      SET "status" = 'ENVIADO'::"events_schema"."OutboxStatus",
          "processed_at" = ${new Date()}
      WHERE o."id" = ${id}
        AND o."status" IN (
          'PENDIENTE'::"events_schema"."OutboxStatus",
          'EN_PROCESO'::"events_schema"."OutboxStatus"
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
  }

  async markOutboxFailed(id: string, error: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.notificationOutbox.findUnique({
        where: { id },
        select: { recipientId: true, status: true, channel: true, destination: true, retryCount: true, maxRetries: true },
      });

      if (
        !current ||
        (current.status !== 'PENDIENTE' && current.status !== 'EN_PROCESO') ||
        (current.channel === 'EMAIL' && !current.destination)
      ) {
        return;
      }

      const recipient = await tx.user.findUnique({
        where: { id: current.recipientId },
        select: { id: true, email: true, isActive: true },
      });
      if (
        recipient &&
        (!recipient.isActive || recipient.email === `anonymized_${recipient.id}@anonymized.invalid`)
      ) {
        return;
      }

      const nextRetry = current.retryCount + 1;
      const isPermanent = nextRetry >= current.maxRetries;

      await tx.notificationOutbox.updateMany({
        where: {
          id,
          status: { in: ['PENDIENTE', 'EN_PROCESO'] },
          ...(current.channel === 'EMAIL' ? { destination: { not: null } } : {}),
        },
        data: {
          retryCount: nextRetry,
          status: isPermanent ? 'FALLIDO' : 'PENDIENTE',
          lastError: error,
        },
      });
    });
  }
}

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
    const rows = await this.prisma.notificationOutbox.findMany({
      where: {
        status: 'PENDIENTE',
        retryCount: { lt: 3 },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });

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
    }));
  }

  async markOutboxProcessed(id: string): Promise<void> {
    await this.prisma.notificationOutbox.update({
      where: { id },
      data: {
        status: 'ENVIADO',
        processedAt: new Date(),
      },
    });
  }

  async markOutboxFailed(id: string, error: string): Promise<void> {
    const current = await this.prisma.notificationOutbox.findUnique({
      where: { id },
      select: { retryCount: true, maxRetries: true },
    });

    if (!current) return;

    const nextRetry = current.retryCount + 1;
    const isPermanent = nextRetry >= current.maxRetries;

    await this.prisma.notificationOutbox.update({
      where: { id },
      data: {
        retryCount: nextRetry,
        status: isPermanent ? 'FALLIDO' : 'PENDIENTE',
        lastError: error,
      },
    });
  }
}

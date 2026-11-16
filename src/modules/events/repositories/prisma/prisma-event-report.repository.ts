import type { PrismaClient, ReportStatus } from '@prisma/client';
import { EventEntityMapper } from '../../mappers/event-entity.mapper';
import type { EventReport } from '../../models/domain/types';
import type { EventReportDetail, IEventReportRepository } from '../event.repository';

export class PrismaEventReportRepository implements IEventReportRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly entityMapper: EventEntityMapper,
  ) {}

  async existsByEventAndReporter(eventId: string, reporterUserId: string): Promise<boolean> {
    const count = await this.prisma.eventReport.count({ where: { eventId, reporterUserId } });
    return count > 0;
  }

  async create(report: EventReport): Promise<EventReport> {
    const entity = await this.prisma.eventReport.create({
      data: {
        eventId: report.eventId,
        reporterUserId: report.reporterUserId,
        reason: report.reason,
        description: report.description,
        status: report.status as ReportStatus,
      },
    });
    return this.entityMapper.toReportDomain(entity);
  }

  async countReportsByEvent(eventId: string): Promise<number> {
    return this.prisma.eventReport.count({
      where: {
        eventId,
        status: { in: ['RECIBIDO', 'EN_REVISION'] },
      },
    });
  }

  async findReports(filter?: { status?: string; eventId?: string }): Promise<EventReportDetail[]> {
    const rows = await this.prisma.eventReport.findMany({
      where: {
        ...(filter?.status ? { status: filter.status as ReportStatus } : {}),
        ...(filter?.eventId ? { eventId: filter.eventId } : {}),
      },
      include: {
        event: { select: { title: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    return rows.map((r) => ({
      ...this.entityMapper.toReportDomain(r),
      eventTitle: r.event?.title,
      reviewedBy: r.reviewedBy,
      reviewedAt: r.reviewedAt,
      resolutionNotes: r.resolutionNotes,
    }));
  }

  async findById(id: string): Promise<EventReportDetail | null> {
    const row = await this.prisma.eventReport.findUnique({
      where: { id },
      include: {
        event: { select: { title: true } },
      },
    });

    if (!row) return null;

    return {
      ...this.entityMapper.toReportDomain(row),
      eventTitle: row.event?.title,
      reviewedBy: row.reviewedBy,
      reviewedAt: row.reviewedAt,
      resolutionNotes: row.resolutionNotes,
    };
  }

  async resolve(
    id: string,
    status: 'RESUELTO' | 'DESESTIMADO',
    reviewedBy: string,
    resolutionNotes: string,
  ): Promise<void> {
    await this.prisma.eventReport.update({
      where: { id },
      data: {
        status,
        reviewedBy,
        reviewedAt: new Date(),
        resolutionNotes,
      },
    });
  }
}

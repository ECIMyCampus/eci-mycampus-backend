import { Prisma, type PrismaClient, type ReportStatus } from '@prisma/client';
import {
  ConflictException,
  InvalidStateException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import { EventEntityMapper } from '../../mappers/event-entity.mapper';
import type { EventReport } from '../../models/domain/types';
import type { EventReportDetail, IEventReportRepository, ReportCreationOutcome } from '../event.repository';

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
    try {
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
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Ya registraste una denuncia para este evento.');
      }
      throw error;
    }
  }

  /**
   * Serializes report insertion per event row (`FOR UPDATE`) so concurrent reports
   * crossing the 3-active-report threshold produce exactly one `thresholdCrossed = true`
   * signal without losing or duplicating alerts, closing the transaction before I/O.
   */
  async createWithThresholdCheck(report: EventReport): Promise<ReportCreationOutcome> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        SELECT 1
        FROM "events_schema"."events"
        WHERE "id" = ${report.eventId}
        FOR UPDATE
      `;
      const eventRow = await tx.event.findUnique({
        where: { id: report.eventId },
        select: { status: true },
      });
      if (!eventRow) {
        throw new ResourceNotFoundException(`Evento con ID '${report.eventId}' no encontrado.`);
      }
      if (eventRow.status !== 'PUBLICADO') {
        throw new InvalidStateException(`No se puede REPORTAR el evento desde el estado ${eventRow.status}.`);
      }

      const previousActiveCount = await tx.eventReport.count({
        where: {
          eventId: report.eventId,
          status: { in: ['RECIBIDO', 'EN_REVISION'] },
        },
      });

      let entity;
      try {
        entity = await tx.eventReport.create({
          data: {
            eventId: report.eventId,
            reporterUserId: report.reporterUserId,
            reason: report.reason,
            description: report.description,
            status: report.status as ReportStatus,
          },
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new ConflictException('Ya registraste una denuncia para este evento.');
        }
        throw error;
      }

      const isCreatedActive = entity.status === 'RECIBIDO' || entity.status === 'EN_REVISION';
      const activeReportsCount = previousActiveCount + (isCreatedActive ? 1 : 0);
      const thresholdCrossed = previousActiveCount < 3 && activeReportsCount >= 3;

      return {
        report: this.entityMapper.toReportDomain(entity),
        activeReportsCount,
        thresholdCrossed,
      };
    });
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

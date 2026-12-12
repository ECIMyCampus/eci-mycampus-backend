import { Prisma, type PrismaClient, type ReportStatus } from '@prisma/client';
import type { TransactionContext } from '../../../../shared/application/unit-of-work';
import {
  ConflictException,
  InvalidStateException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import { runInPrismaTransaction } from '../../../../shared/persistence/prisma-transaction';
import { EventEntityMapper } from '../../mappers/event-entity.mapper';
import type { EventReport } from '../../models/domain/types';
import type { EventReportDetail, IEventReportRepository, ReportCreationOutcome } from '../event.repository';
import { lockEventRowTx } from './event-space-conflict';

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
   * Serializes report insertion per event row (`FOR UPDATE` on Event first) so
   * concurrent reports or resolutions never compute the threshold on uncommitted
   * intermediate counts. The transaction closes before any notification I/O.
   */
  async createWithThresholdCheck(
    report: EventReport,
    txContext?: TransactionContext,
  ): Promise<ReportCreationOutcome> {
    return runInPrismaTransaction(this.prisma, txContext, async (tx) => {
      await lockEventRowTx(tx, report.eventId);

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

  /**
   * Follows the exact same lock order as `createWithThresholdCheck` (Event row lock first,
   * then report status validation and update) so threshold transitions stay consistent.
   */
  async resolve(
    id: string,
    status: 'RESUELTO' | 'DESESTIMADO',
    reviewedBy: string,
    resolutionNotes: string,
  ): Promise<void> {
    const targetReport = await this.prisma.eventReport.findUnique({
      where: { id },
      select: { eventId: true },
    });
    if (!targetReport) {
      throw new ResourceNotFoundException(`Denuncia con ID '${id}' no encontrada.`);
    }

    await this.prisma.$transaction(async (tx) => {
      await lockEventRowTx(tx, targetReport.eventId);

      const currentReport = await tx.eventReport.findUnique({
        where: { id },
        select: { status: true },
      });
      if (!currentReport) {
        throw new ResourceNotFoundException(`Denuncia con ID '${id}' no encontrada.`);
      }
      if (currentReport.status !== 'RECIBIDO' && currentReport.status !== 'EN_REVISION') {
        throw new ConflictException(`La denuncia '${id}' ya fue cerrada con estado '${currentReport.status}'.`);
      }

      const updated = await tx.eventReport.updateMany({
        where: {
          id,
          status: { in: ['RECIBIDO', 'EN_REVISION'] },
        },
        data: {
          status,
          reviewedBy,
          reviewedAt: new Date(),
          resolutionNotes,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException(`La denuncia '${id}' ya fue cerrada concurrentemente.`);
      }
    });
  }
}

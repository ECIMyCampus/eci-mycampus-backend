import type { PrismaClient, Prisma, ReportStatus, EventCategory } from '@prisma/client';
import {
  BadRequestException,
  BusinessRuleException,
  ForbiddenException,
} from '../../../../shared/errors/app.exception';
import {
  findPublishedSpaceConflictTx,
  lockEventRowTx,
  lockEventSpaceTx,
  normalizeEventSpaceLocation,
} from '../../../events';
import type {
  ApproveProposalOptions,
  IModerationRepository,
  ModerationAuditEntry,
  ResolveReportOptions,
  ResolveReportOutcome,
} from '../moderation.repository';
import type {
  ModerationProposalResponseDTO,
  ModerationReportResponseDTO,
  ModerationSummaryResponseDTO,
} from '../../models/dto/response/moderation.response.dto';
import type {
  PendingProposalsQueryDTO,
  ReportsQueryDTO,
} from '../../models/dto/request/moderation.request.dto';

class AbortReportTransaction extends Error {
  constructor(readonly outcome: ResolveReportOutcome) {
    super(outcome);
  }
}

const HIGH_URGENCY_WINDOW_MS = 48 * 60 * 60 * 1000;

function computeProposalUrgency(startTime: Date, referenceNow: Date): 'ALTA' | 'NORMAL' {
  return startTime.getTime() - referenceNow.getTime() <= HIGH_URGENCY_WINDOW_MS ? 'ALTA' : 'NORMAL';
}

function buildPendingProposalsWhere(
  query: PendingProposalsQueryDTO,
  referenceNow: Date,
): Prisma.EventWhereInput {
  const highUrgencyCutoff = new Date(referenceNow.getTime() + HIGH_URGENCY_WINDOW_MS);

  return {
    status: 'PENDIENTE_APROBACION',
    ...(query.category ? { category: query.category as EventCategory } : {}),
    ...(query.urgency === 'ALTA'
      ? { startTime: { lte: highUrgencyCutoff } }
      : query.urgency === 'NORMAL'
        ? { startTime: { gt: highUrgencyCutoff } }
        : {}),
  };
}

export class PrismaModerationRepository implements IModerationRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findPendingProposals(
    query: PendingProposalsQueryDTO,
    now?: Date,
  ): Promise<ModerationProposalResponseDTO[]> {
    const referenceNow = now ?? new Date();
    const where = buildPendingProposalsWhere(query, referenceNow);

    const rows = await this.prisma.event.findMany({
      where,
      orderBy: { startTime: 'asc' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });

    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      category: r.category,
      organizerId: r.organizerId,
      organizerName: r.organizerName,
      buildingId: r.buildingId,
      specificLocation: r.specificLocation,
      startTime: r.startTime.toISOString(),
      endTime: r.endTime.toISOString(),
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      urgency: computeProposalUrgency(r.startTime, referenceNow),
    }));
  }

  async countPendingProposals(query: PendingProposalsQueryDTO, now?: Date): Promise<number> {
    const referenceNow = now ?? new Date();
    return this.prisma.event.count({
      where: buildPendingProposalsWhere(query, referenceNow),
    });
  }

  async findProposalById(id: string, now?: Date): Promise<ModerationProposalResponseDTO | null> {
    const r = await this.prisma.event.findUnique({
      where: { id },
    });

    // Private drafts (BORRADOR) belong strictly to their owner and must never be exposed in moderation.
    if (!r || r.status === 'BORRADOR') return null;

    const referenceNow = now ?? new Date();

    return {
      id: r.id,
      title: r.title,
      description: r.description,
      category: r.category,
      organizerId: r.organizerId,
      organizerName: r.organizerName,
      buildingId: r.buildingId,
      specificLocation: r.specificLocation,
      startTime: r.startTime.toISOString(),
      endTime: r.endTime.toISOString(),
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      urgency: computeProposalUrgency(r.startTime, referenceNow),
    };
  }

  private async transitionPendingProposal(
    eventId: string,
    data: Prisma.EventUpdateManyMutationInput,
    audit?: ModerationAuditEntry,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.event.updateMany({
        where: {
          id: eventId,
          status: 'PENDIENTE_APROBACION',
        },
        data,
      });

      if (updated.count !== 1) {
        return false;
      }

      if (audit) {
        await tx.auditLog.create({
          data: {
            actorId: audit.actorId,
            action: audit.action,
            targetEntity: audit.targetEntity,
            targetId: audit.targetId,
            payload: audit.payload as Prisma.InputJsonValue,
            ipAddress: audit.ipAddress,
          },
        });
      }

      return true;
    });
  }

  async approveProposal(
    eventId: string,
    options: ApproveProposalOptions,
    audit?: ModerationAuditEntry,
  ): Promise<boolean> {
    const approverId = options?.approverId?.trim();
    if (!approverId) {
      throw new ForbiddenException(
        'Se requiere la identidad obligatoria del aprobador para dictaminar la propuesta.',
        'ACCESS_DENIED',
      );
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const meta = await this.prisma.event.findUnique({
        where: { id: eventId },
        select: { buildingId: true, specificLocation: true },
      });
      if (!meta) return false;

      const outcome = await this.prisma.$transaction(async (tx) => {
        await lockEventSpaceTx(tx, meta.buildingId, meta.specificLocation);

        await lockEventRowTx(tx, eventId);
        const current = await tx.event.findUnique({
          where: { id: eventId },
          select: {
            status: true,
            organizerId: true,
            buildingId: true,
            specificLocation: true,
            startTime: true,
            endTime: true,
          },
        });
        if (!current) {
          return 'NOT_PENDING' as const;
        }
        if (current.status === 'BORRADOR' && current.organizerId !== approverId) {
          return 'NOT_PENDING' as const;
        }
        if (current.organizerId === approverId) {
          throw new ForbiddenException(
            'El propietario del evento no puede aprobar ni rechazar su propia propuesta.',
            'ACCESS_DENIED',
          );
        }
        if (current.status !== 'PENDIENTE_APROBACION') {
          return 'NOT_PENDING' as const;
        }
        const referenceNow = options.now ?? new Date();
        if (current.startTime.getTime() <= referenceNow.getTime()) {
          throw new BadRequestException(
            'No es posible aprobar una propuesta cuya fecha de inicio ya ocurrió o está en curso.',
          );
        }
        if (
          (options.expectedStartTime && current.startTime.getTime() !== options.expectedStartTime.getTime()) ||
          (options.expectedEndTime && current.endTime.getTime() !== options.expectedEndTime.getTime())
        ) {
          return 'NOT_PENDING' as const;
        }
        if (
          options.expectedBuildingId &&
          (current.buildingId !== options.expectedBuildingId ||
            (options.expectedSpecificLocation !== undefined &&
              normalizeEventSpaceLocation(current.specificLocation) !==
                normalizeEventSpaceLocation(options.expectedSpecificLocation)))
        ) {
          return 'NOT_PENDING' as const;
        }
        if (
          current.buildingId !== meta.buildingId ||
          normalizeEventSpaceLocation(current.specificLocation) !==
            normalizeEventSpaceLocation(meta.specificLocation)
        ) {
          return 'SPACE_CHANGED' as const;
        }

        const conflict = await findPublishedSpaceConflictTx(tx, {
          buildingId: current.buildingId,
          specificLocation: current.specificLocation,
          startTime: current.startTime,
          endTime: current.endTime,
          excludeEventId: eventId,
        });
        if (conflict) {
          throw new BusinessRuleException(
            `Conflicto espacial preventivo (RF-APR-03): el espacio '${current.specificLocation}' ya fue asignado a otro evento en esa misma franja horaria.`,
          );
        }

        const updated = await tx.event.updateMany({
          where: { id: eventId, status: 'PENDIENTE_APROBACION' },
          data: { status: 'PUBLICADO' },
        });
        if (updated.count !== 1) {
          return 'NOT_PENDING' as const;
        }

        if (audit) {
          await tx.auditLog.create({
            data: {
              actorId: audit.actorId,
              action: audit.action,
              targetEntity: audit.targetEntity,
              targetId: audit.targetId,
              payload: audit.payload as Prisma.InputJsonValue,
              ipAddress: audit.ipAddress,
            },
          });
        }
        return 'APPROVED' as const;
      });

      if (outcome === 'SPACE_CHANGED') {
        continue;
      }
      return outcome === 'APPROVED';
    }
    return false;
  }

  async rejectProposal(eventId: string, reason: string, audit?: ModerationAuditEntry): Promise<boolean> {
    return this.transitionPendingProposal(eventId, { status: 'RECHAZADO', rejectionReason: reason }, audit);
  }

  async findReports(query: ReportsQueryDTO): Promise<ModerationReportResponseDTO[]> {
    const where: Prisma.EventReportWhereInput = {
      ...(query.status ? { status: query.status as ReportStatus } : {}),
      ...(query.eventId ? { eventId: query.eventId } : {}),
    };

    const rows = await this.prisma.eventReport.findMany({
      where,
      select: {
        id: true,
        eventId: true,
        reason: true,
        description: true,
        status: true,
        reviewedBy: true,
        reviewedAt: true,
        resolutionNotes: true,
        createdAt: true,
        event: { select: { title: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    return rows.map((r) => ({
      id: r.id,
      eventId: r.eventId,
      eventTitle: r.event?.title,
      reason: r.reason,
      description: r.description,
      status: r.status,
      reviewedBy: r.reviewedBy,
      reviewedAt: r.reviewedAt?.toISOString() ?? null,
      resolutionNotes: r.resolutionNotes,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async findReportById(id: string): Promise<ModerationReportResponseDTO | null> {
    const r = await this.prisma.eventReport.findUnique({
      where: { id },
      select: {
        id: true,
        eventId: true,
        reason: true,
        description: true,
        status: true,
        reviewedBy: true,
        reviewedAt: true,
        resolutionNotes: true,
        createdAt: true,
        event: { select: { title: true } },
      },
    });

    if (!r) return null;

    return {
      id: r.id,
      eventId: r.eventId,
      eventTitle: r.event?.title,
      reason: r.reason,
      description: r.description,
      status: r.status,
      reviewedBy: r.reviewedBy,
      reviewedAt: r.reviewedAt?.toISOString() ?? null,
      resolutionNotes: r.resolutionNotes,
      createdAt: r.createdAt.toISOString(),
    };
  }

  async resolveReport(
    reportId: string,
    status: 'RESUELTO' | 'DESESTIMADO',
    reviewedBy: string,
    resolutionNotes: string,
    options?: ResolveReportOptions,
  ): Promise<ResolveReportOutcome> {
    const targetReport = await this.prisma.eventReport.findUnique({
      where: { id: reportId },
      select: { eventId: true },
    });
    const eventId = targetReport?.eventId ?? options?.cancelEventId;
    if (!eventId) {
      return 'REPORT_CONFLICT';
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Lock order matches createWithThresholdCheck: acquire Event FOR UPDATE first
        // before re-validating and mutating event_reports so threshold re-crossings never race.
        await lockEventRowTx(tx, eventId);

        const currentReport = await tx.eventReport.findUnique({
          where: { id: reportId },
          select: { status: true },
        });
        if (
          !currentReport ||
          (currentReport.status !== 'RECIBIDO' && currentReport.status !== 'EN_REVISION')
        ) {
          return 'REPORT_CONFLICT';
        }

        const updated = await tx.eventReport.updateMany({
          where: {
            id: reportId,
            status: { in: ['RECIBIDO', 'EN_REVISION'] },
          },
          data: {
            status: status as ReportStatus,
            reviewedBy,
            reviewedAt: new Date(),
            resolutionNotes,
          },
        });

        if (updated.count !== 1) {
          return 'REPORT_CONFLICT';
        }

        if (options?.cancelEventId) {
          const cancelled = await tx.event.updateMany({
            where: {
              id: options.cancelEventId,
              status: { notIn: ['CANCELADO', 'ARCHIVADO'] },
            },
            data: {
              status: 'CANCELADO',
              cancellationReason: resolutionNotes,
            },
          });

          if (cancelled.count !== 1) {
            const existingEvent = await tx.event.findUnique({
              where: { id: options.cancelEventId },
              select: { status: true },
            });
            // Throw inside $transaction so PostgreSQL rolls back the report transition when no event was cancelled.
            throw new AbortReportTransaction(existingEvent ? 'EVENT_TERMINAL' : 'EVENT_NOT_FOUND');
          }
        }

        if (options?.audit) {
          await tx.auditLog.create({
            data: {
              actorId: options.audit.actorId,
              action: options.audit.action,
              targetEntity: options.audit.targetEntity,
              targetId: options.audit.targetId,
              payload: options.audit.payload as Prisma.InputJsonValue,
              ipAddress: options.audit.ipAddress,
            },
          });
        }

        return 'RESOLVED';
      });
    } catch (err) {
      if (err instanceof AbortReportTransaction) {
        return err.outcome;
      }
      throw err;
    }
  }

  async cancelEvent(eventId: string, reason: string): Promise<void> {
    await this.prisma.event.update({
      where: { id: eventId },
      data: {
        status: 'CANCELADO',
        cancellationReason: reason,
      },
    });
  }

  async countSummary(): Promise<ModerationSummaryResponseDTO> {
    const [pendingProposalsCount, openReportsCount] = await Promise.all([
      this.prisma.event.count({ where: { status: 'PENDIENTE_APROBACION' } }),
      this.prisma.eventReport.count({ where: { status: { in: ['RECIBIDO', 'EN_REVISION'] } } }),
    ]);

    return { pendingProposalsCount, openReportsCount };
  }

  async logAudit(entry: ModerationAuditEntry): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        actorId: entry.actorId,
        action: entry.action,
        targetEntity: entry.targetEntity,
        targetId: entry.targetId,
        payload: entry.payload as Prisma.InputJsonValue,
        ipAddress: entry.ipAddress,
      },
    });
  }
}

import type { PrismaClient, Prisma, ReportStatus, EventCategory } from '@prisma/client';
import type {
  IModerationRepository,
  ModerationAuditEntry,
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

export class PrismaModerationRepository implements IModerationRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findPendingProposals(query: PendingProposalsQueryDTO): Promise<ModerationProposalResponseDTO[]> {
    const where: Prisma.EventWhereInput = {
      status: 'PENDIENTE_APROBACION',
      ...(query.category ? { category: query.category as EventCategory } : {}),
    };

    const rows = await this.prisma.event.findMany({
      where,
      orderBy: { startTime: 'asc' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });

    const now = Date.now();
    const mapped: ModerationProposalResponseDTO[] = rows.map((r) => {
      const timeUntilStart = r.startTime.getTime() - now;
      const urgency: 'ALTA' | 'NORMAL' = timeUntilStart <= 48 * 60 * 60 * 1000 ? 'ALTA' : 'NORMAL';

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
        urgency,
      };
    });

    if (query.urgency) {
      return mapped.filter((p) => p.urgency === query.urgency);
    }

    return mapped;
  }

  async findProposalById(id: string): Promise<ModerationProposalResponseDTO | null> {
    const r = await this.prisma.event.findUnique({
      where: { id },
    });

    // Private drafts (BORRADOR) belong strictly to their owner and must never be exposed in moderation.
    if (!r || r.status === 'BORRADOR') return null;

    const timeUntilStart = r.startTime.getTime() - Date.now();
    const urgency: 'ALTA' | 'NORMAL' = timeUntilStart <= 48 * 60 * 60 * 1000 ? 'ALTA' : 'NORMAL';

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
      urgency,
    };
  }

  async approveProposal(eventId: string): Promise<void> {
    await this.prisma.event.update({
      where: { id: eventId },
      data: { status: 'PUBLICADO' },
    });
  }

  async rejectProposal(eventId: string, reason: string): Promise<void> {
    await this.prisma.event.update({
      where: { id: eventId },
      data: { status: 'RECHAZADO', rejectionReason: reason },
    });
  }

  async findReports(query: ReportsQueryDTO): Promise<ModerationReportResponseDTO[]> {
    const where: Prisma.EventReportWhereInput = {
      ...(query.status ? { status: query.status as ReportStatus } : {}),
      ...(query.eventId ? { eventId: query.eventId } : {}),
    };

    const rows = await this.prisma.eventReport.findMany({
      where,
      include: {
        event: { select: { title: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    return rows.map((r) => ({
      id: r.id,
      eventId: r.eventId,
      eventTitle: r.event?.title,
      reporterUserId: r.reporterUserId,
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
      include: {
        event: { select: { title: true } },
      },
    });

    if (!r) return null;

    return {
      id: r.id,
      eventId: r.eventId,
      eventTitle: r.event?.title,
      reporterUserId: r.reporterUserId,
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
  ): Promise<void> {
    await this.prisma.eventReport.update({
      where: { id: reportId },
      data: {
        status: status as ReportStatus,
        reviewedBy,
        reviewedAt: new Date(),
        resolutionNotes,
      },
    });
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

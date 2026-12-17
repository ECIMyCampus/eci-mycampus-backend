import { BadRequestException, ForbiddenException } from '../../../src/shared/errors/app.exception';
import type {
  ApproveProposalOptions,
  IModerationRepository,
  ModerationAuditEntry,
  RejectProposalOptions,
  ResolveReportOptions,
  ResolveReportOutcome,
  SetEventFeaturedOutcome,
} from '../../../src/modules/moderation/repositories/moderation.repository';
import type {
  ModerationProposalResponseDTO,
  ModerationReportResponseDTO,
  ModerationSummaryResponseDTO,
} from '../../../src/modules/moderation/models/dto/response/moderation.response.dto';
import type {
  PendingProposalsQueryDTO,
  ReportsQueryDTO,
} from '../../../src/modules/moderation/models/dto/request/moderation.request.dto';

const HIGH_URGENCY_WINDOW_MS = 48 * 60 * 60 * 1000;

export interface InMemoryModerationReportRecord extends ModerationReportResponseDTO {
  reporterUserId?: string;
}

function toPublicReportDto(record: InMemoryModerationReportRecord): ModerationReportResponseDTO {
  const { reporterUserId: _omitted, ...publicDto } = record;
  return { ...publicDto };
}

function resolveUrgency(startTimeIso: string, referenceNow: Date): 'ALTA' | 'NORMAL' {
  return new Date(startTimeIso).getTime() - referenceNow.getTime() <= HIGH_URGENCY_WINDOW_MS ? 'ALTA' : 'NORMAL';
}

export class InMemoryModerationRepository implements IModerationRepository {
  proposals: ModerationProposalResponseDTO[] = [];
  reports: InMemoryModerationReportRecord[] = [];
  audits: ModerationAuditEntry[] = [];
  cancelledEvents: { eventId: string; reason: string }[] = [];
  eventStatuses: Map<string, string> = new Map();
  featuredEvents: Map<string, boolean> = new Map();
  deletedEventIds: Set<string> = new Set();

  private filterPendingProposals(
    query: PendingProposalsQueryDTO,
    referenceNow: Date,
  ): ModerationProposalResponseDTO[] {
    let result = this.proposals
      .filter((p) => p.status === 'PENDIENTE_APROBACION')
      .map((p) => ({
        ...p,
        urgency: resolveUrgency(p.startTime, referenceNow),
      }));
    if (query.category) {
      result = result.filter((p) => p.category === query.category);
    }
    if (query.urgency) {
      result = result.filter((p) => p.urgency === query.urgency);
    }
    return result.sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());
  }

  async findPendingProposals(
    query: PendingProposalsQueryDTO,
    now?: Date,
  ): Promise<ModerationProposalResponseDTO[]> {
    const filtered = this.filterPendingProposals(query, now ?? new Date());
    const start = (query.page - 1) * query.limit;
    return filtered.slice(start, start + query.limit);
  }

  async countPendingProposals(query: PendingProposalsQueryDTO, now?: Date): Promise<number> {
    return this.filterPendingProposals(query, now ?? new Date()).length;
  }

  async findProposalById(id: string, now?: Date): Promise<ModerationProposalResponseDTO | null> {
    const proposal = this.proposals.find((p) => p.id === id);
    if (!proposal || proposal.status === 'BORRADOR') {
      return null;
    }
    return {
      ...proposal,
      urgency: resolveUrgency(proposal.startTime, now ?? new Date()),
    };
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
    const p = this.proposals.find((x) => x.id === eventId);
    if (!p) {
      return false;
    }
    if (p.status === 'BORRADOR' && p.organizerId !== approverId) {
      return false;
    }
    if (p.organizerId === approverId) {
      throw new ForbiddenException(
        'El propietario del evento no puede aprobar ni rechazar su propia propuesta.',
        'ACCESS_DENIED',
      );
    }
    if (p.status !== 'PENDIENTE_APROBACION') {
      return false;
    }
    const referenceNow = options.now ?? new Date();
    if (new Date(p.startTime).getTime() <= referenceNow.getTime()) {
      throw new BadRequestException(
        'No es posible aprobar una propuesta cuya fecha de inicio ya ocurrió o está en curso.',
      );
    }
    if (
      (options.expectedStartTime && new Date(p.startTime).getTime() !== options.expectedStartTime.getTime()) ||
      (options.expectedEndTime && new Date(p.endTime).getTime() !== options.expectedEndTime.getTime()) ||
      (options.expectedBuildingId && p.buildingId !== options.expectedBuildingId)
    ) {
      return false;
    }
    p.status = 'PUBLICADO';
    if (audit) {
      this.audits.push(audit);
    }
    return true;
  }

  async rejectProposal(
    eventId: string,
    _reason: string,
    audit?: ModerationAuditEntry,
    options?: RejectProposalOptions,
  ): Promise<boolean> {
    const p = this.proposals.find((x) => x.id === eventId);
    if (!p) {
      return false;
    }
    if (options?.rejectSelfOrganizerId?.trim() === p.organizerId) {
      throw new ForbiddenException(
        'El propietario del evento no puede aprobar ni rechazar su propia propuesta.',
        'ACCESS_DENIED',
      );
    }
    if (p.status !== 'PENDIENTE_APROBACION') {
      return false;
    }
    p.status = 'RECHAZADO';
    if (audit) {
      this.audits.push(audit);
    }
    options?.onTransitioned?.({
      eventId: p.id,
      title: p.title,
      organizerId: p.organizerId,
      organizerEmail: null,
      stateVersion: 2,
      wasPendingRescheduleNotice: false,
      startTime: new Date(p.startTime),
      endTime: new Date(p.endTime),
      buildingId: p.buildingId,
      specificLocation: p.specificLocation,
      modality: 'PRESENCIAL',
      confirmedAttendees: [],
    });
    return true;
  }

  async findReports(query: ReportsQueryDTO): Promise<ModerationReportResponseDTO[]> {
    let result = [...this.reports];
    if (query.status) {
      result = result.filter((r) => r.status === query.status);
    }
    if (query.eventId) {
      result = result.filter((r) => r.eventId === query.eventId);
    }
    return result.map(toPublicReportDto);
  }

  async findReportById(id: string): Promise<ModerationReportResponseDTO | null> {
    const found = this.reports.find((r) => r.id === id);
    return found ? toPublicReportDto(found) : null;
  }

  async resolveReport(
    reportId: string,
    status: 'RESUELTO' | 'DESESTIMADO',
    reviewedBy: string,
    resolutionNotes: string,
    options?: ResolveReportOptions,
  ): Promise<ResolveReportOutcome> {
    const r = this.reports.find((x) => x.id === reportId);
    if (!r || (r.status !== 'RECIBIDO' && r.status !== 'EN_REVISION')) {
      return 'REPORT_CONFLICT';
    }
    if (options?.cancelEventId) {
      if (this.deletedEventIds.has(options.cancelEventId)) {
        return 'EVENT_NOT_FOUND';
      }
      const existingStatus =
        this.eventStatuses.get(options.cancelEventId) ??
        this.proposals.find((p) => p.id === options.cancelEventId)?.status;
      if (existingStatus === 'CANCELADO' || existingStatus === 'ARCHIVADO') {
        return 'EVENT_TERMINAL';
      }
      this.eventStatuses.set(options.cancelEventId, 'CANCELADO');
      const linkedProposal = this.proposals.find((p) => p.id === options.cancelEventId);
      if (linkedProposal) {
        linkedProposal.status = 'CANCELADO';
      }
      this.cancelledEvents.push({ eventId: options.cancelEventId, reason: resolutionNotes });
    }
    r.status = status;
    r.reviewedBy = reviewedBy;
    r.reviewedAt = new Date().toISOString();
    r.resolutionNotes = resolutionNotes;
    if (options?.audit) {
      this.audits.push(options.audit);
    }
    return 'RESOLVED';
  }

  async countSummary(): Promise<ModerationSummaryResponseDTO> {
    const pendingProposalsCount = this.proposals.filter((p) => p.status === 'PENDIENTE_APROBACION').length;
    const openReportsCount = this.reports.filter((r) => r.status === 'RECIBIDO' || r.status === 'EN_REVISION').length;
    return { pendingProposalsCount, openReportsCount };
  }

  async setEventFeatured(
    eventId: string,
    featured: boolean,
    approverId: string,
    audit: ModerationAuditEntry,
  ): Promise<SetEventFeaturedOutcome> {
    if (this.deletedEventIds.has(eventId)) {
      return { status: 'NOT_FOUND' };
    }
    const proposal = this.proposals.find((p) => p.id === eventId);
    const status = this.eventStatuses.get(eventId) ?? proposal?.status;
    if (!status) {
      return { status: 'NOT_FOUND' };
    }
    if (proposal && proposal.organizerId === approverId) {
      return { status: 'SELF_MODERATION' };
    }
    if (status !== 'PUBLICADO') {
      return { status: 'NOT_PUBLISHED', currentStatus: status };
    }
    this.featuredEvents.set(eventId, featured);
    this.audits.push({
      ...audit,
      payload: {
        ...audit.payload,
        title: proposal?.title ?? 'Evento institucional',
        featured,
      },
    });
    return {
      status: 'UPDATED',
      id: eventId,
      title: proposal?.title ?? 'Evento institucional',
      eventStatus: status,
      isFeatured: featured,
      updatedAt: new Date(),
    };
  }

  async logAudit(entry: ModerationAuditEntry): Promise<void> {
    this.audits.push(entry);
  }
}

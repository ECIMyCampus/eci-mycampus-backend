import type {
  IModerationRepository,
  ModerationAuditEntry,
  ResolveReportOptions,
  ResolveReportOutcome,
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

export class InMemoryModerationRepository implements IModerationRepository {
  proposals: ModerationProposalResponseDTO[] = [];
  reports: ModerationReportResponseDTO[] = [];
  audits: ModerationAuditEntry[] = [];
  cancelledEvents: { eventId: string; reason: string }[] = [];
  eventStatuses: Map<string, string> = new Map();
  deletedEventIds: Set<string> = new Set();

  async findPendingProposals(query: PendingProposalsQueryDTO): Promise<ModerationProposalResponseDTO[]> {
    let result = this.proposals.filter((p) => p.status === 'PENDIENTE_APROBACION');
    if (query.category) {
      result = result.filter((p) => p.category === query.category);
    }
    if (query.urgency) {
      result = result.filter((p) => p.urgency === query.urgency);
    }
    return result;
  }

  async findProposalById(id: string): Promise<ModerationProposalResponseDTO | null> {
    const proposal = this.proposals.find((p) => p.id === id);
    if (!proposal || proposal.status === 'BORRADOR') {
      return null;
    }
    return proposal;
  }

  async approveProposal(eventId: string, audit?: ModerationAuditEntry): Promise<boolean> {
    const p = this.proposals.find((x) => x.id === eventId);
    if (!p || p.status !== 'PENDIENTE_APROBACION') {
      return false;
    }
    p.status = 'PUBLICADO';
    if (audit) {
      this.audits.push(audit);
    }
    return true;
  }

  async rejectProposal(eventId: string, _reason: string, audit?: ModerationAuditEntry): Promise<boolean> {
    const p = this.proposals.find((x) => x.id === eventId);
    if (!p || p.status !== 'PENDIENTE_APROBACION') {
      return false;
    }
    p.status = 'RECHAZADO';
    if (audit) {
      this.audits.push(audit);
    }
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
    return result;
  }

  async findReportById(id: string): Promise<ModerationReportResponseDTO | null> {
    return this.reports.find((r) => r.id === id) ?? null;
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

  async cancelEvent(eventId: string, reason: string): Promise<void> {
    this.cancelledEvents.push({ eventId, reason });
  }

  async countSummary(): Promise<ModerationSummaryResponseDTO> {
    const pendingProposalsCount = this.proposals.filter((p) => p.status === 'PENDIENTE_APROBACION').length;
    const openReportsCount = this.reports.filter((r) => r.status === 'RECIBIDO' || r.status === 'EN_REVISION').length;
    return { pendingProposalsCount, openReportsCount };
  }

  async logAudit(entry: ModerationAuditEntry): Promise<void> {
    this.audits.push(entry);
  }
}

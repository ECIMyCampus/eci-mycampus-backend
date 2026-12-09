import type {
  IModerationRepository,
  ModerationAuditEntry,
  ResolveReportOptions,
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
  ): Promise<boolean> {
    const r = this.reports.find((x) => x.id === reportId);
    if (!r || (r.status !== 'RECIBIDO' && r.status !== 'EN_REVISION')) {
      return false;
    }
    r.status = status;
    r.reviewedBy = reviewedBy;
    r.reviewedAt = new Date().toISOString();
    r.resolutionNotes = resolutionNotes;
    if (options?.cancelEventId) {
      this.cancelledEvents.push({ eventId: options.cancelEventId, reason: resolutionNotes });
    }
    if (options?.audit) {
      this.audits.push(options.audit);
    }
    return true;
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

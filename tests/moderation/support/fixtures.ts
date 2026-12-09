import type {
  IModerationRepository,
  ModerationAuditEntry,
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

  async approveProposal(eventId: string): Promise<void> {
    const p = this.proposals.find((x) => x.id === eventId);
    if (p) p.status = 'PUBLICADO';
  }

  async rejectProposal(eventId: string, _reason: string): Promise<void> {
    const p = this.proposals.find((x) => x.id === eventId);
    if (p) p.status = 'RECHAZADO';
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
  ): Promise<void> {
    const r = this.reports.find((x) => x.id === reportId);
    if (r) {
      r.status = status;
      r.reviewedBy = reviewedBy;
      r.reviewedAt = new Date().toISOString();
      r.resolutionNotes = resolutionNotes;
    }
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

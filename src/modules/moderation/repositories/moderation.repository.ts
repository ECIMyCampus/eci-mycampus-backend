import type {
  ModerationProposalResponseDTO,
  ModerationReportResponseDTO,
  ModerationSummaryResponseDTO,
} from '../models/dto/response/moderation.response.dto';
import type { PendingProposalsQueryDTO, ReportsQueryDTO } from '../models/dto/request/moderation.request.dto';

export interface ModerationAuditEntry {
  actorId: string;
  action: string;
  targetEntity: string;
  targetId: string;
  payload: Record<string, unknown>;
  ipAddress: string;
}

export interface IModerationRepository {
  findPendingProposals(query: PendingProposalsQueryDTO): Promise<ModerationProposalResponseDTO[]>;
  findProposalById(id: string): Promise<ModerationProposalResponseDTO | null>;
  approveProposal(eventId: string): Promise<void>;
  rejectProposal(eventId: string, reason: string): Promise<void>;

  findReports(query: ReportsQueryDTO): Promise<ModerationReportResponseDTO[]>;
  findReportById(id: string): Promise<ModerationReportResponseDTO | null>;
  resolveReport(
    reportId: string,
    status: 'RESUELTO' | 'DESESTIMADO',
    reviewedBy: string,
    resolutionNotes: string,
  ): Promise<void>;
  cancelEvent(eventId: string, reason: string): Promise<void>;

  countSummary(): Promise<ModerationSummaryResponseDTO>;
  logAudit(entry: ModerationAuditEntry): Promise<void>;
}

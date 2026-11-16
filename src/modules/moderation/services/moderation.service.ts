import type {
  PendingProposalsQueryDTO,
  ReportsQueryDTO,
  ResolveReportRequestDTO,
} from '../models/dto/request/moderation.request.dto';
import type {
  ModerationProposalResponseDTO,
  ModerationReportResponseDTO,
  ModerationSummaryResponseDTO,
} from '../models/dto/response/moderation.response.dto';

export interface IModerationService {
  getSummary(): Promise<ModerationSummaryResponseDTO>;
  getPendingProposals(query: PendingProposalsQueryDTO): Promise<ModerationProposalResponseDTO[]>;
  getProposalById(id: string): Promise<ModerationProposalResponseDTO>;
  approveProposal(eventId: string, moderatorId: string, ipAddress: string): Promise<void>;
  rejectProposal(eventId: string, reason: string, moderatorId: string, ipAddress: string): Promise<void>;

  getReports(query: ReportsQueryDTO): Promise<ModerationReportResponseDTO[]>;
  getReportById(id: string): Promise<ModerationReportResponseDTO>;
  resolveReport(
    reportId: string,
    dto: ResolveReportRequestDTO,
    moderatorId: string,
    ipAddress: string,
  ): Promise<void>;
}

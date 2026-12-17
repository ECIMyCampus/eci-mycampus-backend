import type { Actor } from '../../../shared/security/identity';
import type {
  PendingProposalsQueryDTO,
  ReportsQueryDTO,
  ResolveReportRequestDTO,
} from '../models/dto/request/moderation.request.dto';
import type {
  ModerationProposalResponseDTO,
  ModerationReportResponseDTO,
  ModerationSummaryResponseDTO,
  SetEventFeaturedResponseDTO,
} from '../models/dto/response/moderation.response.dto';

export type ModerationActor = Pick<Actor, 'id' | 'permissions'>;

export interface ModerationProposalsPage {
  items: ModerationProposalResponseDTO[];
  total: number;
}

export interface IModerationService {
  getSummary(actor?: ModerationActor): Promise<ModerationSummaryResponseDTO>;
  getPendingProposals(query: PendingProposalsQueryDTO, actor?: ModerationActor): Promise<ModerationProposalResponseDTO[]>;
  getPendingProposalsPage?(
    query: PendingProposalsQueryDTO,
    actor?: ModerationActor,
  ): Promise<ModerationProposalsPage>;
  getProposalById(id: string, actor?: ModerationActor): Promise<ModerationProposalResponseDTO>;
  approveProposal(eventId: string, actor: ModerationActor, ipAddress?: string): Promise<void>;
  rejectProposal(eventId: string, reason: string, actor: ModerationActor, ipAddress?: string): Promise<void>;

  getReports(query: ReportsQueryDTO, actor?: ModerationActor): Promise<ModerationReportResponseDTO[]>;
  getReportById(id: string, actor?: ModerationActor): Promise<ModerationReportResponseDTO>;
  resolveReport(
    reportId: string,
    dto: ResolveReportRequestDTO,
    actor: ModerationActor,
    ipAddress?: string,
  ): Promise<void>;
  setEventFeatured(
    eventId: string,
    featured: boolean,
    actor: ModerationActor,
    ipAddress?: string,
  ): Promise<SetEventFeaturedResponseDTO>;
}

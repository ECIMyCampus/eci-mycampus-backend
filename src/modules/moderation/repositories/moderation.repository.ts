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

export interface ResolveReportOptions {
  cancelEventId?: string;
  audit?: ModerationAuditEntry;
}

export interface ApproveProposalOptions {
  /** Mandatory approver user ID compared against `organizerId` inside the locked transaction. */
  approverId: string;
  /** Reference timestamp (`now`) used inside the transaction to verify `startTime > now`. */
  now?: Date;
  /** Guards against concurrent schedule updates between initial read and approval commit. */
  expectedStartTime?: Date;
  expectedEndTime?: Date;
  expectedBuildingId?: string;
  expectedSpecificLocation?: string;
}

export type ResolveReportOutcome =
  | 'RESOLVED'
  | 'REPORT_CONFLICT'
  | 'EVENT_NOT_FOUND'
  | 'EVENT_TERMINAL';

export interface IModerationRepository {
  findPendingProposals(query: PendingProposalsQueryDTO, now?: Date): Promise<ModerationProposalResponseDTO[]>;
  countPendingProposals(query: PendingProposalsQueryDTO, now?: Date): Promise<number>;
  findProposalById(id: string, now?: Date): Promise<ModerationProposalResponseDTO | null>;
  approveProposal(
    eventId: string,
    options: ApproveProposalOptions,
    audit?: ModerationAuditEntry,
  ): Promise<boolean>;
  rejectProposal(eventId: string, reason: string, audit?: ModerationAuditEntry): Promise<boolean>;

  findReports(query: ReportsQueryDTO): Promise<ModerationReportResponseDTO[]>;
  findReportById(id: string): Promise<ModerationReportResponseDTO | null>;
  resolveReport(
    reportId: string,
    status: 'RESUELTO' | 'DESESTIMADO',
    reviewedBy: string,
    resolutionNotes: string,
    options?: ResolveReportOptions,
  ): Promise<ResolveReportOutcome>;
  cancelEvent(eventId: string, reason: string): Promise<void>;

  countSummary(): Promise<ModerationSummaryResponseDTO>;
  logAudit(entry: ModerationAuditEntry): Promise<void>;
}

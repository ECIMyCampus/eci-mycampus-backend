import type { TransactionContext } from '../../../shared/application/unit-of-work';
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

export interface ModerationRecipientContact {
  id: string;
  email: string | null;
}

export interface ModerationProposalTransitionSnapshot {
  eventId: string;
  title: string;
  organizerId: string;
  organizerEmail: string | null;
  stateVersion: number;
  wasPendingRescheduleNotice: boolean;
  startTime: Date;
  endTime: Date;
  buildingId: string;
  specificLocation: string;
  modality: string;
  confirmedAttendees: ModerationRecipientContact[];
}

export interface ModerationCancelledEventSnapshot {
  eventId: string;
  title: string;
  startTime?: Date;
  organizer: ModerationRecipientContact | null;
  confirmedAttendees: ModerationRecipientContact[];
}

export interface ResolveReportOptions {
  cancelEventId?: string;
  audit?: ModerationAuditEntry;
  onEventCancelled?: (snapshot: ModerationCancelledEventSnapshot) => void;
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
  /** Invoked when a concurrent space change asks the outer UoW retry loop to re-acquire locks. */
  onSpaceChanged?: () => void;
  /** Captures locked transition state inside `tx` for atomic Outbox notification generation. */
  onTransitioned?: (snapshot: ModerationProposalTransitionSnapshot) => void;
}

export interface RejectProposalOptions {
  /** Approver identity verified against `organizerId` under `FOR UPDATE`. */
  rejectSelfOrganizerId?: string;
  onTransitioned?: (snapshot: ModerationProposalTransitionSnapshot) => void;
}

export type ResolveReportOutcome =
  | 'RESOLVED'
  | 'REPORT_CONFLICT'
  | 'EVENT_NOT_FOUND'
  | 'EVENT_TERMINAL';

export type SetEventFeaturedOutcome =
  | {
      status: 'UPDATED';
      id: string;
      title: string;
      eventStatus: string;
      isFeatured: boolean;
      updatedAt: Date;
    }
  | { status: 'NOT_FOUND' }
  | { status: 'SELF_MODERATION' }
  | { status: 'NOT_PUBLISHED'; currentStatus: string };

export interface IModerationRepository {
  findPendingProposals(query: PendingProposalsQueryDTO, now?: Date): Promise<ModerationProposalResponseDTO[]>;
  countPendingProposals(query: PendingProposalsQueryDTO, now?: Date): Promise<number>;
  findProposalById(id: string, now?: Date): Promise<ModerationProposalResponseDTO | null>;
  approveProposal(
    eventId: string,
    options: ApproveProposalOptions,
    audit?: ModerationAuditEntry,
    tx?: TransactionContext,
  ): Promise<boolean>;
  rejectProposal(
    eventId: string,
    reason: string,
    audit?: ModerationAuditEntry,
    options?: RejectProposalOptions,
    tx?: TransactionContext,
  ): Promise<boolean>;

  findReports(query: ReportsQueryDTO): Promise<ModerationReportResponseDTO[]>;
  findReportById(id: string, tx?: TransactionContext): Promise<ModerationReportResponseDTO | null>;
  resolveReport(
    reportId: string,
    status: 'RESUELTO' | 'DESESTIMADO',
    reviewedBy: string,
    resolutionNotes: string,
    options?: ResolveReportOptions,
    tx?: TransactionContext,
  ): Promise<ResolveReportOutcome>;

  countSummary(): Promise<ModerationSummaryResponseDTO>;
  setEventFeatured(
    eventId: string,
    featured: boolean,
    approverId: string,
    audit: ModerationAuditEntry,
    tx?: TransactionContext,
  ): Promise<SetEventFeaturedOutcome>;
  logAudit(entry: ModerationAuditEntry): Promise<void>;
}

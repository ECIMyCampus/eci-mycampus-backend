import type { TransactionContext } from '../../../shared/application/unit-of-work';
import type { EventStatus } from '../models/domain/enums';
import type { Event, EventProps } from '../models/domain/event';
import type { EventReport, EventWithStats, RadarCriteria, Registration } from '../models/domain/types';

export interface EventSpaceTarget {
  buildingId: string;
  specificLocation: string;
}

export interface PendingProposalQuotaRule {
  organizerId: string;
  maxPending: number;
}

export interface EventCreateOptions {
  /** Acquires a space advisory lock and checks for overlapping PUBLICADO events inside the write transaction. */
  enforceSpaceConflict?: boolean;
  /** Re-validates inside the transaction that the target building exists and is active. */
  requireActiveBuildingId?: string;
  /** Enforces per-organizer concurrent pending proposal quota inside the write transaction (RN-018). */
  pendingProposalQuota?: PendingProposalQuotaRule;
}

export interface EventAtomicUpdatePatch {
  /** Partial fields submitted by the caller to merge onto the FOR UPDATE locked row inside PG. */
  updates: Partial<EventProps>;
  /** Whether the authenticated organizer may auto-publish on schedule/location change or submission. */
  canPublishDirectly: boolean;
  /** Authoritative clock instant for time validations. */
  now: Date;
  /** When true, transitions BORRADOR or RECHAZADO to PENDIENTE_APROBACION (or PUBLICADO if authorized). */
  submit?: boolean;
}

export interface EventUpdateOptions {
  /** Re-validates `maxCapacity >= confirmedCount` and recalculates `availableCapacity` under `FOR UPDATE`. */
  syncCapacity?: boolean;
  /** Applies partial updates atomically onto the `FOR UPDATE`-locked database row inside PostgreSQL. */
  atomicUpdate?: EventAtomicUpdatePatch;
  /** Acquires the transaction-scoped advisory lock on this destination space before locking the event row. */
  spaceLockTarget?: EventSpaceTarget;
  /** Guards against concurrent relocation changing the space before the row lock was acquired. */
  expectedSpace?: EventSpaceTarget;
  /** Requires the persisted event to match this exact status under `FOR UPDATE`. */
  expectedStatus?: EventStatus;
  /** Requires the persisted event status to be one of these states under `FOR UPDATE`. */
  allowedPreviousStatuses?: readonly EventStatus[];
  /** Rejects updates when a concurrent operation already transitioned the event to CANCELADO or ARCHIVADO. */
  rejectTerminalStates?: boolean;
  /** Re-validates +2h cumulative extension and active endTime against locked row state. */
  extendValidation?: {
    newEndTime: Date;
    now: Date;
  };
  /** Re-checks overlapping PUBLICADO events inside the same locked transaction. */
  spaceConflictCheck?: {
    startTime?: Date;
    usePreviousEndAsStart?: boolean;
    endTime: Date;
    onlyWhenPublished?: boolean;
  };
  /** Re-validates inside the transaction that the target building exists and is active. */
  requireActiveBuildingId?: string;
  /** Enforces per-organizer concurrent pending proposal quota inside the write transaction (RN-018). */
  pendingProposalQuota?: PendingProposalQuotaRule;
  /** Forces `stateVersion` increment on state/schedule changes. */
  incrementStateVersion?: boolean;
  /** Captures locked transition context inside the write transaction before commit. */
  onUpdated?: (snapshot: {
    previousStatus: EventStatus;
    newStatus: EventStatus;
    scheduleOrLocationChanged: boolean;
    stateVersion: number;
    pendingRescheduleNotice: boolean;
    wasPendingRescheduleNotice: boolean;
  }) => void;
}

export interface EventTransitionSnapshot {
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
}

export interface EventTransitionOptions {
  /** Acquires a space advisory lock and validates no published overlap inside the same transition transaction. */
  enforceSpaceConflict?: boolean;
  /** Re-validates inside the transaction that the event has not started yet (`startTime > requireStartAfter`). */
  requireStartAfter?: Date;
  /** Re-validates inside the transaction that the approver is not the organizer (`organizerId !== rejectSelfOrganizerId`). */
  rejectSelfOrganizerId?: string;
  /** Captures locked pre/post transition data for deterministic notification generation inside `tx`. */
  onTransitioned?: (snapshot: EventTransitionSnapshot) => void;
}

export interface EventRecipientContact {
  id: string;
  email: string | null;
}

export interface ReportCreationOutcome {
  report: EventReport;
  activeReportsCount: number;
  thresholdCrossed: boolean;
}

export interface IEventLifecyclePort {
  isBuildingActive(buildingId: string, tx?: TransactionContext): Promise<boolean>;
  findActiveApproverIds(tx?: TransactionContext): Promise<string[]>;
  findActiveApproverRecipients?(
    excludeUserId?: string,
    tx?: TransactionContext,
  ): Promise<EventRecipientContact[]>;
  findConfirmedAttendeeRecipients?(
    eventId: string,
    tx?: TransactionContext,
  ): Promise<EventRecipientContact[]>;
  findOrganizerRecipient?(
    organizerId: string,
    tx?: TransactionContext,
  ): Promise<EventRecipientContact | null>;
}

/**
 * Puertos de persistencia. Los servicios y validadores dependen de estas
 * abstracciones (DIP), nunca de Prisma directamente.
 */
export interface IEventRepository {
  findById(id: string, tx?: TransactionContext): Promise<Event | null>;
  findRadar(criteria: RadarCriteria, now: Date): Promise<EventWithStats[]>;
  create(event: Event, options?: EventCreateOptions, tx?: TransactionContext): Promise<Event>;
  update(id: string, event: Event, options?: EventUpdateOptions, tx?: TransactionContext): Promise<Event>;
  updateStatus(event: Event, tx?: TransactionContext): Promise<Event>;
  transitionStatus(
    event: Event,
    expectedStatus: EventStatus,
    options?: EventTransitionOptions,
    tx?: TransactionContext,
  ): Promise<boolean>;
  countPendingProposalsByOrganizer(organizerId: string): Promise<number>;
  findOverlappingEvents(
    buildingId: string,
    specificLocation: string,
    startTime: Date,
    endTime: Date,
    excludeEventId?: string,
  ): Promise<Event[]>;
  findByOrganizer(organizerId: string, status?: Event['status']): Promise<Event[]>;
}

export interface IRegistrationRepository {
  findByEventAndUser(eventId: string, userId: string): Promise<Registration | null>;
  countActiveByEvent?(eventId: string): Promise<number>;
}

export interface EventReportDetail extends EventReport {
  eventTitle?: string;
  reviewedBy?: string | null;
  reviewedAt?: Date | null;
  resolutionNotes?: string | null;
}

export interface IEventReportRepository {
  existsByEventAndReporter(eventId: string, reporterUserId: string): Promise<boolean>;
  create(report: EventReport): Promise<EventReport>;
  createWithThresholdCheck(report: EventReport, tx?: TransactionContext): Promise<ReportCreationOutcome>;
  countReportsByEvent(eventId: string): Promise<number>;
  findReports(filter?: { status?: string; eventId?: string }): Promise<EventReportDetail[]>;
  findById(id: string): Promise<EventReportDetail | null>;
  resolve(id: string, status: 'RESUELTO' | 'DESESTIMADO', reviewedBy: string, resolutionNotes: string): Promise<void>;
}

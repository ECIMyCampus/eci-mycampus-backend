import type { BlobContainerKind } from '../../../shared/application/blob-storage';
import type { TransactionContext } from '../../../shared/application/unit-of-work';
import type { User, UserCapability, UserRole } from '../../auth';
import type { SuppressedIdentityMatchers } from '../models/domain/arco-privacy';

export interface AuditLogPayload {
  actorId?: string | null;
  action: string;
  targetEntity: string;
  targetId: string;
  payload?: Record<string, unknown> | null;
  ipAddress: string;
}

export interface UserQueryFilters {
  q?: string;
  role?: UserRole;
  permission?: UserCapability;
  isActive?: boolean;
  facultyId?: string;
  page: number;
  limit: number;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface UpdatePermissionsParams {
  userId: string;
  permissions: UserCapability[];
  actorId: string;
  ipAddress: string;
}

export interface UpdatePermissionsResult {
  user: User;
  sessionsRevoked: boolean;
}

export interface PersonalDataExportRecord {
  user: User;
  registrations: Array<{
    id: string;
    eventId: string;
    eventTitle: string;
    status: 'CONFIRMADA' | 'CANCELADA' | 'ASISTIO';
    registeredAt: Date;
    cancelledAt: Date | null;
    eventStartTime: Date;
  }>;
  favorites: Array<{
    id: string;
    eventId: string;
    eventTitle: string;
    createdAt: Date;
  }>;
  questions: Array<{
    id: string;
    eventId: string;
    eventTitle: string;
    question: string;
    answer: string | null;
    answeredAt: Date | null;
    isPublic: boolean;
    createdAt: Date;
  }>;
  reportsCreated: Array<{
    id: string;
    eventId: string;
    eventTitle: string;
    reason: string;
    description: string | null;
    status: 'RECIBIDO' | 'EN_REVISION' | 'RESUELTO' | 'DESESTIMADO';
    createdAt: Date;
    reviewedAt: Date | null;
  }>;
  notifications: Array<{
    id: string;
    title: string;
    message: string;
    type: string;
    isRead: boolean;
    readAt: Date | null;
    linkUrl: string | null;
    createdAt: Date;
  }>;
}

export interface AdminDataExportTxParams<T> {
  targetUserId: string;
  actorId: string;
  ticketReference?: string;
  ipAddress: string;
  notificationsOverride?: PersonalDataExportRecord['notifications'];
  buildExport: (record: PersonalDataExportRecord) => T;
}

export interface SelfDataExportTxParams<T> {
  userId: string;
  ipAddress: string;
  buildExport: (user: User) => T;
}

export interface AnonymizeUserParams {
  targetUserId: string;
  actorId: string;
  requestReference: string;
  reason: string;
  transferOrganizerToId?: string;
  ipAddress: string;
  skipAudit?: boolean;
}

export interface AnonymizeUserResult {
  anonymizedUserId: string;
  anonymizedAt: Date;
  canceledRegistrationsCount: number;
  handledEventsCount: number;
  previousAvatarUrl?: string | null;
  identityMatchers?: SuppressedIdentityMatchers;
}

export interface UpdateStatusParams {
  userId: string;
  isActive: boolean;
  reason?: string;
  actorId: string;
  ipAddress: string;
  skipAudit?: boolean;
}

export interface UpdateStatusResult {
  user: User;
  cancelledPendingEvents: number;
  revertedPublishedEvents: number;
  cancelledRegistrations: number;
  priorityAlertsCreated: number;
  updatedTokenVersion?: number;
  revertedEventsDetail?: Array<{ id: string; title: string }>;
  alertRecipients?: Array<{ id: string; email: string }>;
}

export interface UpdateProfileAvatarResult {
  user: User;
  previousAvatarUrl: string | null;
}

export interface PendingMediaBlobCleanup {
  targetId: string;
  container: BlobContainerKind;
  objectKey: string;
  sourceOperation: string;
  createdAt: Date;
}

export interface IUserProfileRepository {
  findById(id: string): Promise<User | null>;
  findPaginated(filters: UserQueryFilters): Promise<PaginatedResult<User>>;
  updateProfile(
    userId: string,
    data: {
      fullName?: string;
      academicProgram?: string | null;
      semester?: number | null;
      interests?: string[];
      avatarUrl?: string | null;
      useMicrosoftPhoto?: boolean;
      emailReminders?: boolean;
    },
    tx?: TransactionContext,
  ): Promise<User>;
  updateProfileAvatar(
    userId: string,
    data: { avatarUrl: string | null; useMicrosoftPhoto?: boolean },
    tx?: TransactionContext,
  ): Promise<UpdateProfileAvatarResult>;
  findPendingMediaBlobCleanups(limit?: number): Promise<PendingMediaBlobCleanup[]>;
  updatePermissions(params: UpdatePermissionsParams): Promise<UpdatePermissionsResult>;
  updateRole(userId: string, role: UserRole, actorId: string): Promise<User>;
  updateStatus(params: UpdateStatusParams, tx?: TransactionContext): Promise<UpdateStatusResult>;
  updateOrganizerStatus(userId: string, isAuthorized: boolean, actorId: string): Promise<User>;
  updatePassword(userId: string, newPasswordHash: string): Promise<void>;
  exportAdminPersonalData<T>(params: AdminDataExportTxParams<T>, tx?: TransactionContext): Promise<T>;
  exportSelfPersonalData<T>(params: SelfDataExportTxParams<T>): Promise<T>;
  anonymizeUserByAdmin(params: AnonymizeUserParams, tx?: TransactionContext): Promise<AnonymizeUserResult>;
  logAudit(entry: AuditLogPayload, tx?: TransactionContext): Promise<void>;
}

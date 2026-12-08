import type { User, UserCapability, UserRole } from '../../auth';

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
  ): Promise<User>;
  updatePermissions(params: UpdatePermissionsParams): Promise<UpdatePermissionsResult>;
  updateRole(userId: string, role: UserRole, actorId?: string): Promise<User>;
  updateStatus(userId: string, isActive: boolean, actorId?: string): Promise<User>;
  updateOrganizerStatus(userId: string, isAuthorized: boolean): Promise<User>;
  updatePassword(userId: string, newPasswordHash: string): Promise<void>;
  anonymizeUserData(userId: string): Promise<void>;
  cleanupSuspendedUserActivities(userId: string): Promise<{ cancelledEvents: number; cancelledRegistrations: number }>;
  logAudit(entry: AuditLogPayload): Promise<void>;
}

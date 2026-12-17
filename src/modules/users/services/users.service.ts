import type { AuthorizedActor } from '../../../shared/security/identity';
import type {
  AdminDataExportQueryDTO,
  AdminUsersQueryDTO,
  AnonymizeUserRequestDTO,
  ChangePasswordRequestDTO,
  UpdateOrganizerStatusRequestDTO,
  UpdateProfileRequestDTO,
  UpdateUserPermissionsRequestDTO,
  UpdateUserRoleRequestDTO,
  UpdateUserStatusRequestDTO,
} from '../models/dto/request/user.request.dto';
import type {
  AdminUserDataExportResponseDTO,
  AnonymizeUserResponseDTO,
  PaginatedUsersResponseDTO,
  UpdateUserPermissionsResponseDTO,
  UserDataExportResponseDTO,
  UserDetailResponseDTO,
  UserPermissionsResponseDTO,
} from '../models/dto/response/user.response.dto';

export type UsersAdminActor = AuthorizedActor;

export interface UploadProfilePhotoInput {
  buffer: Buffer;
  declaredMimeType?: string;
}

export interface ReconcileMediaCleanupsOptions {
  readonly signal?: AbortSignal;
  readonly stopSignal?: AbortSignal;
  readonly renewLease?: () => Promise<boolean>;
  readonly leaseDurationMs?: number;
  readonly clock?: () => number;
}

export interface MediaBlobCleanupSummary {
  scannedCount: number;
  cleanedCount: number;
  remainingFailedCount: number;
  completed: boolean;
  interruptedReason?: 'aborted' | 'lease_lost';
}

export interface IUsersService {
  getProfile(userId: string): Promise<UserDetailResponseDTO>;
  updateProfile(
    userId: string,
    dto: UpdateProfileRequestDTO,
    ipAddress?: string,
  ): Promise<UserDetailResponseDTO>;
  uploadProfilePhoto(
    userId: string,
    input: UploadProfilePhotoInput,
    ipAddress?: string,
  ): Promise<UserDetailResponseDTO>;
  deleteProfilePhoto(userId: string, ipAddress?: string): Promise<void>;
  reconcilePendingMediaCleanups(
    limit?: number,
    options?: ReconcileMediaCleanupsOptions,
  ): Promise<MediaBlobCleanupSummary>;
  changePassword(userId: string, dto: ChangePasswordRequestDTO, ipAddress?: string): Promise<void>;
  /** @deprecated Transitional §3.3 endpoint retained until frozen frontend removes DownloadMyData. */
  exportUserData(userId: string, ipAddress?: string): Promise<UserDataExportResponseDTO>;

  // Admin
  listUsers(query: AdminUsersQueryDTO, actor: UsersAdminActor): Promise<PaginatedUsersResponseDTO>;
  getUserById(userId: string, actor: UsersAdminActor): Promise<UserDetailResponseDTO>;
  getUserPermissions(userId: string, actor: UsersAdminActor): Promise<UserPermissionsResponseDTO>;
  updateUserPermissions(
    userId: string,
    dto: UpdateUserPermissionsRequestDTO,
    actor: UsersAdminActor,
    ipAddress?: string,
  ): Promise<UpdateUserPermissionsResponseDTO>;
  exportUserDataByAdmin(
    targetUserId: string,
    query: AdminDataExportQueryDTO,
    actor: UsersAdminActor,
    ipAddress?: string,
  ): Promise<AdminUserDataExportResponseDTO>;
  anonymizeUserByAdmin(
    targetUserId: string,
    dto: AnonymizeUserRequestDTO,
    actor: UsersAdminActor,
    ipAddress?: string,
  ): Promise<AnonymizeUserResponseDTO>;
  updateUserRole(
    userId: string,
    dto: UpdateUserRoleRequestDTO,
    actor: UsersAdminActor,
    ipAddress?: string,
  ): Promise<UserDetailResponseDTO>;
  updateUserStatus(
    userId: string,
    dto: UpdateUserStatusRequestDTO,
    actor: UsersAdminActor,
    ipAddress?: string,
  ): Promise<UserDetailResponseDTO>;
  updateOrganizerStatus(
    userId: string,
    dto: UpdateOrganizerStatusRequestDTO,
    actor: UsersAdminActor,
    ipAddress?: string,
  ): Promise<UserDetailResponseDTO>;
}

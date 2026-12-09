import type { Actor } from '../../../shared/security/identity';
import type {
  AdminUsersQueryDTO,
  ChangePasswordRequestDTO,
  UpdateOrganizerStatusRequestDTO,
  UpdateProfileRequestDTO,
  UpdateUserPermissionsRequestDTO,
  UpdateUserRoleRequestDTO,
  UpdateUserStatusRequestDTO,
} from '../models/dto/request/user.request.dto';
import type {
  PaginatedUsersResponseDTO,
  UpdateUserPermissionsResponseDTO,
  UserDataExportResponseDTO,
  UserDetailResponseDTO,
  UserPermissionsResponseDTO,
} from '../models/dto/response/user.response.dto';

export type UsersAdminActor = Pick<Actor, 'id' | 'permissions'>;
export type UsersActorRef = string | UsersAdminActor;

export interface IUsersService {
  getProfile(userId: string): Promise<UserDetailResponseDTO>;
  updateProfile(
    userId: string,
    dto: UpdateProfileRequestDTO,
    ipAddress?: string,
  ): Promise<UserDetailResponseDTO>;
  changePassword(userId: string, dto: ChangePasswordRequestDTO, ipAddress?: string): Promise<void>;
  exportUserData(userId: string, ipAddress?: string): Promise<UserDataExportResponseDTO>;
  deleteUserData(userId: string, ipAddress?: string): Promise<void>;

  // Admin
  listUsers(query: AdminUsersQueryDTO, actor?: UsersAdminActor): Promise<PaginatedUsersResponseDTO>;
  getUserById(userId: string, actor?: UsersAdminActor): Promise<UserDetailResponseDTO>;
  getUserPermissions(userId: string, actor?: UsersAdminActor): Promise<UserPermissionsResponseDTO>;
  updateUserPermissions(
    userId: string,
    dto: UpdateUserPermissionsRequestDTO,
    actorOrId: UsersActorRef,
    ipAddress?: string,
  ): Promise<UpdateUserPermissionsResponseDTO>;
  updateUserRole(
    userId: string,
    dto: UpdateUserRoleRequestDTO,
    actorOrId?: UsersActorRef,
    ipAddress?: string,
  ): Promise<UserDetailResponseDTO>;
  updateUserStatus(
    userId: string,
    dto: UpdateUserStatusRequestDTO,
    actorOrId?: UsersActorRef,
    ipAddress?: string,
  ): Promise<UserDetailResponseDTO>;
  updateOrganizerStatus(
    userId: string,
    dto: UpdateOrganizerStatusRequestDTO,
    actorOrId?: UsersActorRef,
    ipAddress?: string,
  ): Promise<UserDetailResponseDTO>;
}

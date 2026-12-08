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
  listUsers(query: AdminUsersQueryDTO): Promise<PaginatedUsersResponseDTO>;
  getUserById(userId: string): Promise<UserDetailResponseDTO>;
  getUserPermissions(userId: string): Promise<UserPermissionsResponseDTO>;
  updateUserPermissions(
    userId: string,
    dto: UpdateUserPermissionsRequestDTO,
    actorId: string,
    ipAddress?: string,
  ): Promise<UpdateUserPermissionsResponseDTO>;
  updateUserRole(
    userId: string,
    dto: UpdateUserRoleRequestDTO,
    actorId?: string,
    ipAddress?: string,
  ): Promise<UserDetailResponseDTO>;
  updateUserStatus(
    userId: string,
    dto: UpdateUserStatusRequestDTO,
    actorId?: string,
    ipAddress?: string,
  ): Promise<UserDetailResponseDTO>;
  updateOrganizerStatus(
    userId: string,
    dto: UpdateOrganizerStatusRequestDTO,
    actorId?: string,
    ipAddress?: string,
  ): Promise<UserDetailResponseDTO>;
}

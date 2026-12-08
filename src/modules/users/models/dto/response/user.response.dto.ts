import { z } from 'zod';
import { USER_AFFILIATIONS, USER_CAPABILITIES, USER_ROLES } from '../../../../auth';

export const UserDetailResponseSchema = z.object({
  id: z.string(),
  email: z.string(),
  affiliation: z.enum(USER_AFFILIATIONS),
  permissions: z.array(z.enum(USER_CAPABILITIES)),
  role: z.enum(USER_ROLES),
  isActive: z.boolean(),
  isEmailVerified: z.boolean(),
  fullName: z.string(),
  facultyId: z.string().nullable(),
  academicProgram: z.string().nullable(),
  semester: z.number().int().nullable(),
  interests: z.array(z.string()),
  avatarUrl: z.string().nullable(),
  useMicrosoftPhoto: z.boolean(),
  emailReminders: z.boolean(),
  isAuthorizedOrganizer: z.boolean(),
  habeasDataAcceptedAt: z.string(),
  dataConsentVersion: z.string().nullable(),
  dataConsentAt: z.string().nullable(),
  createdAt: z.string(),
});

export const UserPermissionsResponseSchema = z.object({
  userId: z.string(),
  affiliation: z.enum(USER_AFFILIATIONS),
  permissions: z.array(z.enum(USER_CAPABILITIES)),
  role: z.enum(USER_ROLES),
  isAuthorizedOrganizer: z.boolean(),
  updatedAt: z.string(),
});

export const UpdateUserPermissionsResponseSchema = UserPermissionsResponseSchema.extend({
  sessionsRevoked: z.boolean(),
});

export const PaginatedUsersResponseSchema = z.object({
  items: z.array(UserDetailResponseSchema),
  total: z.number().int(),
  page: z.number().int(),
  limit: z.number().int(),
  totalPages: z.number().int(),
});

export const UserDataExportResponseSchema = z.object({
  user: UserDetailResponseSchema,
  exportTimestamp: z.string(),
  formatVersion: z.string(),
  habeasDataNotice: z.string(),
});

export const MessageResponseSchema = z.object({
  message: z.string(),
});

export type UserDetailResponseDTO = z.infer<typeof UserDetailResponseSchema>;
export type UserPermissionsResponseDTO = z.infer<typeof UserPermissionsResponseSchema>;
export type UpdateUserPermissionsResponseDTO = z.infer<typeof UpdateUserPermissionsResponseSchema>;
export type PaginatedUsersResponseDTO = z.infer<typeof PaginatedUsersResponseSchema>;
export type UserDataExportResponseDTO = z.infer<typeof UserDataExportResponseSchema>;
export type MessageResponseDTO = z.infer<typeof MessageResponseSchema>;

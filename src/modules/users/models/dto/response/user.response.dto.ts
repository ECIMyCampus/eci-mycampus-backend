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

export const AdminExportProfileSchema = z.object({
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
  lastLoginAt: z.string().nullable(),
  createdAt: z.string(),
});

export const AdminExportConsentSchema = z.object({
  habeasDataAcceptedAt: z.string(),
  dataConsentVersion: z.string().nullable(),
  dataConsentAt: z.string().nullable(),
});

export const AdminExportRegistrationItemSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  eventTitle: z.string(),
  status: z.enum(['CONFIRMADA', 'CANCELADA', 'ASISTIO']),
  registeredAt: z.string(),
  cancelledAt: z.string().nullable(),
});

export const AdminExportCheckinItemSchema = z.object({
  registrationId: z.string(),
  eventId: z.string(),
  eventTitle: z.string(),
  registeredAt: z.string(),
  eventStartTime: z.string(),
});

export const AdminExportFavoriteItemSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  eventTitle: z.string(),
  createdAt: z.string(),
});

export const AdminExportQuestionItemSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  eventTitle: z.string(),
  question: z.string(),
  answer: z.string().nullable(),
  answeredAt: z.string().nullable(),
  isPublic: z.boolean(),
  createdAt: z.string(),
});

export const AdminExportReportCreatedItemSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  eventTitle: z.string(),
  reason: z.string(),
  description: z.string().nullable(),
  status: z.enum(['RECIBIDO', 'EN_REVISION', 'RESUELTO', 'DESESTIMADO']),
  resolutionNotes: z.string().nullable(),
  createdAt: z.string(),
  reviewedAt: z.string().nullable(),
});

export const AdminExportNotificationItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  message: z.string(),
  type: z.string(),
  isRead: z.boolean(),
  readAt: z.string().nullable(),
  linkUrl: z.string().nullable(),
  createdAt: z.string(),
});

export const AdminUserDataExportResponseSchema = z.object({
  profile: AdminExportProfileSchema,
  consent: AdminExportConsentSchema,
  registrations: z.array(AdminExportRegistrationItemSchema),
  checkins: z.array(AdminExportCheckinItemSchema),
  favorites: z.array(AdminExportFavoriteItemSchema),
  questions: z.array(AdminExportQuestionItemSchema),
  reportsCreated: z.array(AdminExportReportCreatedItemSchema),
  notifications: z.array(AdminExportNotificationItemSchema),
  exportTimestamp: z.string(),
  formatVersion: z.string(),
  habeasDataNotice: z.string(),
});

export const AnonymizeUserResponseSchema = z.object({
  anonymizedUserId: z.string(),
  anonymizedAt: z.string(),
  canceledRegistrationsCount: z.number().int().nonnegative(),
  handledEventsCount: z.number().int().nonnegative(),
});

export const MessageResponseSchema = z.object({
  message: z.string(),
});

export type UserDetailResponseDTO = z.infer<typeof UserDetailResponseSchema>;
export type UserPermissionsResponseDTO = z.infer<typeof UserPermissionsResponseSchema>;
export type UpdateUserPermissionsResponseDTO = z.infer<typeof UpdateUserPermissionsResponseSchema>;
export type PaginatedUsersResponseDTO = z.infer<typeof PaginatedUsersResponseSchema>;
export type UserDataExportResponseDTO = z.infer<typeof UserDataExportResponseSchema>;
export type AdminUserDataExportResponseDTO = z.infer<typeof AdminUserDataExportResponseSchema>;
export type AnonymizeUserResponseDTO = z.infer<typeof AnonymizeUserResponseSchema>;
export type MessageResponseDTO = z.infer<typeof MessageResponseSchema>;

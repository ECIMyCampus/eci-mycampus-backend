import { z } from 'zod';
import { USER_AFFILIATIONS, USER_CAPABILITIES, USER_ROLES } from '../../domain/enums';

export const UserProfileResponseSchema = z.object({
  fullName: z.string(),
  facultyId: z.string().nullable(),
  academicProgram: z.string().nullable(),
  semester: z.number().int().nullable(),
  interests: z.array(z.string()),
  avatarUrl: z.string().nullable(),
  useMicrosoftPhoto: z.boolean(),
  emailReminders: z.boolean(),
  isAuthorizedOrganizer: z.boolean(),
});

export const UserResponseSchema = z.object({
  id: z.string(),
  email: z.string(),
  affiliation: z.enum(USER_AFFILIATIONS),
  permissions: z.array(z.enum(USER_CAPABILITIES)),
  role: z.enum(USER_ROLES),
  fullName: z.string(),
  facultyId: z.string().nullable(),
  academicProgram: z.string().nullable(),
  semester: z.number().int().nullable(),
  interests: z.array(z.string()),
  avatarUrl: z.string().nullable(),
  useMicrosoftPhoto: z.boolean(),
  emailReminders: z.boolean(),
  isAuthorizedOrganizer: z.boolean(),
  isEmailVerified: z.boolean(),
  createdAt: z.string(),
});

export const LoginResponseSchema = z.object({
  token: z.string(),
  refreshToken: z.string().optional(),
  user: UserResponseSchema,
});

export const RegisterResponseSchema = z.object({
  message: z.string(),
  user: UserResponseSchema,
});

export const MessageResponseSchema = z.object({
  message: z.string(),
});

export const RefreshTokenResponseSchema = z.object({
  token: z.string(),
  refreshToken: z.string().optional(),
  affiliation: z.enum(USER_AFFILIATIONS),
  permissions: z.array(z.enum(USER_CAPABILITIES)),
  role: z.enum(USER_ROLES),
  isAuthorizedOrganizer: z.boolean(),
});

export type UserProfileResponseDTO = z.infer<typeof UserProfileResponseSchema>;
export type UserResponseDTO = z.infer<typeof UserResponseSchema>;
export type LoginResponseDTO = z.infer<typeof LoginResponseSchema>;
export type RegisterResponseDTO = z.infer<typeof RegisterResponseSchema>;
export type MessageResponseDTO = z.infer<typeof MessageResponseSchema>;
export type RefreshTokenResponseDTO = z.infer<typeof RefreshTokenResponseSchema>;

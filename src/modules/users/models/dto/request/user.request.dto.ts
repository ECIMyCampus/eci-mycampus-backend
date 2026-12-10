import { z } from 'zod';
import { USER_CAPABILITIES, USER_ROLES } from '../../../../auth';

export const UpdateProfileRequestSchema = z
  .object({
    fullName: z.string().trim().min(3, 'El nombre completo debe tener al menos 3 caracteres').max(100).optional(),
    academicProgram: z.string().trim().max(100).nullable().optional(),
    semester: z
      .number()
      .int('El semestre debe ser un número entero')
      .min(1, 'El semestre debe estar entre 1 y 14')
      .max(14, 'El semestre debe estar entre 1 y 14')
      .nullable()
      .optional(),
    interests: z.array(z.string().trim().max(50)).optional(),
    avatarUrl: z.string().url('URL de avatar no válida').nullable().optional(),
    useMicrosoftPhoto: z.boolean({ error: 'useMicrosoftPhoto debe ser booleano' }).optional(),
    emailReminders: z.boolean({ error: 'emailReminders debe ser booleano' }).optional(),
  })
  .strict();

export const ChangePasswordRequestSchema = z
  .object({
    currentPassword: z.string().min(1, 'La contraseña actual es obligatoria'),
    newPassword: z
      .string()
      .min(8, 'La nueva contraseña debe tener al menos 8 caracteres')
      .regex(/[A-Z]/, 'Debe contener al menos una mayúscula')
      .regex(/[0-9]/, 'Debe contener al menos un número'),
  })
  .strict();

export const AdminUsersQuerySchema = z.object({
  q: z.string().trim().optional(),
  role: z.enum(USER_ROLES).optional(),
  permission: z.enum(USER_CAPABILITIES).optional(),
  isActive: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  facultyId: z.string().optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

export const UserPermissionsParamsSchema = z.object({
  id: z.guid('Identificador de persona inválido.'),
});

export const AdminUserIdParamsSchema = UserPermissionsParamsSchema;

export const AdminDataExportQuerySchema = z
  .object({
    ticketReference: z
      .string()
      .trim()
      .min(1, 'La referencia de solicitud no puede estar vacía')
      .max(64, 'La referencia de solicitud no puede superar 64 caracteres')
      .optional(),
  })
  .strict();

export const AnonymizeUserRequestSchema = z
  .object({
    requestReference: z
      .string()
      .trim()
      .min(5, 'La referencia de solicitud debe tener al menos 5 caracteres')
      .max(100, 'La referencia de solicitud no puede superar 100 caracteres'),
    reason: z
      .string()
      .trim()
      .min(10, 'La justificación debe tener al menos 10 caracteres')
      .max(500, 'La justificación no puede superar 500 caracteres'),
    transferOrganizerToId: z.guid('Identificador de organizador sustituto inválido.').optional(),
  })
  .strict();

export const UpdateUserPermissionsRequestSchema = z
  .object({
    permissions: z
      .array(z.enum(USER_CAPABILITIES, { error: 'Etiqueta de permiso no válida.' }))
      .refine(
        (items) => new Set(items).size === items.length,
        'La lista de permisos no puede contener capacidades duplicadas.',
      ),
  })
  .strict();

export const UpdateUserRoleRequestSchema = z
  .object({
    role: z.enum(USER_ROLES),
  })
  .strict();

export const UpdateUserStatusRequestSchema = z
  .object({
    isActive: z.boolean(),
    reason: z
      .string()
      .trim()
      .min(5, 'El motivo debe tener al menos 5 caracteres')
      .max(300, 'El motivo no puede superar los 300 caracteres')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.isActive && (!data.reason || data.reason.trim().length < 5)) {
      ctx.addIssue({
        code: 'custom',
        path: ['reason'],
        message: 'Se requiere un motivo de entre 5 y 300 caracteres para desactivar la cuenta.',
      });
    }
  });

export const UpdateOrganizerStatusRequestSchema = z
  .object({
    isAuthorizedOrganizer: z.boolean(),
  })
  .strict();

export type UpdateProfileRequestDTO = z.infer<typeof UpdateProfileRequestSchema>;
export type ChangePasswordRequestDTO = z.infer<typeof ChangePasswordRequestSchema>;
export type AdminUsersQueryDTO = z.infer<typeof AdminUsersQuerySchema>;
export type UserPermissionsParamsDTO = z.infer<typeof UserPermissionsParamsSchema>;
export type AdminUserIdParamsDTO = z.infer<typeof AdminUserIdParamsSchema>;
export type AdminDataExportQueryDTO = z.infer<typeof AdminDataExportQuerySchema>;
export type AnonymizeUserRequestDTO = z.infer<typeof AnonymizeUserRequestSchema>;
export type UpdateUserPermissionsRequestDTO = z.infer<typeof UpdateUserPermissionsRequestSchema>;
export type UpdateUserRoleRequestDTO = z.infer<typeof UpdateUserRoleRequestSchema>;
export type UpdateUserStatusRequestDTO = z.infer<typeof UpdateUserStatusRequestSchema>;
export type UpdateOrganizerStatusRequestDTO = z.infer<typeof UpdateOrganizerStatusRequestSchema>;

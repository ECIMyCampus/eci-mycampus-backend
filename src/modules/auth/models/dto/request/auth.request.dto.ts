import { z } from 'zod';
import { isInstitutionalEmail } from '../../../../../shared/security/identity';

/**
 * Layer 1 validation (HTTP boundary): syntax, field types, and institutional email domain rules.
 * `.strict()` prevents mass assignment.
 */
export const RegisterRequestSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email('Formato de correo electrónico no válido')
      .refine(
        (val) => isInstitutionalEmail(val),
        'El registro exige un correo institucional válido (@mail.escuelaing.edu.co o @escuelaing.edu.co)',
      ),
    password: z
      .string()
      .min(8, 'La contraseña debe contener al menos 8 caracteres')
      .regex(/[A-Z]/, 'La contraseña debe contener al menos una letra mayúscula')
      .regex(/[0-9]/, 'La contraseña debe contener al menos un número'),
    fullName: z.string().trim().min(3, 'El nombre completo debe tener al menos 3 caracteres').max(100),
    facultyId: z.guid('Identificador de facultad no válido').optional(),
    academicProgram: z.string().trim().max(100).optional(),
    semester: z
      .number()
      .int('El semestre debe ser un número entero')
      .min(1, 'El semestre debe estar entre 1 y 14')
      .max(14, 'El semestre debe estar entre 1 y 14')
      .optional(),
    interests: z.array(z.string().trim().max(50)).default([]),
    habeasDataAccepted: z.literal(true, {
      error: 'Debe aceptar la política de tratamiento de datos (Habeas Data)',
    }),
  })
  .strict();

export const LoginRequestSchema = z
  .object({
    email: z.string().trim().email('Formato de correo no válido'),
    password: z.string().min(1, 'La contraseña es obligatoria'),
  })
  .strict();

export const RefreshTokenRequestSchema = z
  .object({
    refreshToken: z.string().min(1, 'El token de renovación es obligatorio').optional(),
  })
  .strict();

export const ForgotPasswordRequestSchema = z
  .object({
    email: z.string().trim().email('Formato de correo no válido'),
  })
  .strict();

export const ResetPasswordRequestSchema = z
  .object({
    token: z.string().min(1, 'El token de recuperación es obligatorio'),
    newPassword: z
      .string()
      .min(8, 'La contraseña debe contener al menos 8 caracteres')
      .regex(/[A-Z]/, 'La contraseña debe contener al menos una letra mayúscula')
      .regex(/[0-9]/, 'La contraseña debe contener al menos un número'),
  })
  .strict();

export const VerifyEmailRequestSchema = z
  .object({
    token: z.string().min(1, 'El token de verificación es obligatorio'),
  })
  .strict();

export const ResendVerificationRequestSchema = z
  .object({
    email: z.string().trim().email('Formato de correo no válido'),
  })
  .strict();

export type RegisterRequestDTO = z.infer<typeof RegisterRequestSchema>;
export type LoginRequestDTO = z.infer<typeof LoginRequestSchema>;
export type RefreshTokenRequestDTO = z.infer<typeof RefreshTokenRequestSchema>;
export type ForgotPasswordRequestDTO = z.infer<typeof ForgotPasswordRequestSchema>;
export type ResetPasswordRequestDTO = z.infer<typeof ResetPasswordRequestSchema>;
export type VerifyEmailRequestDTO = z.infer<typeof VerifyEmailRequestSchema>;
export type ResendVerificationRequestDTO = z.infer<typeof ResendVerificationRequestSchema>;

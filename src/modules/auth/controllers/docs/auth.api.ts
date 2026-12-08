import {
  ForgotPasswordRequestSchema,
  LoginRequestSchema,
  RefreshTokenRequestSchema,
  RegisterRequestSchema,
  ResendVerificationRequestSchema,
  ResetPasswordRequestSchema,
  VerifyEmailRequestSchema,
} from '../../models/dto/request/auth.request.dto';
import {
  LoginResponseSchema,
  MessageResponseSchema,
  RefreshTokenResponseSchema,
  RegisterResponseSchema,
  UserResponseSchema,
} from '../../models/dto/response/auth.response.dto';
import { ErrorResponseSchema } from '../../../../shared/errors/error.response.dto';

const TAG = ['Autenticación'];
const bearer = [{ bearerAuth: [] }];

const errors = {
  400: ErrorResponseSchema.describe('Datos de entrada malformados'),
  401: ErrorResponseSchema.describe('Credenciales inválidas o no autenticado'),
  403: ErrorResponseSchema.describe('Rol o estado de cuenta sin permisos suficientes'),
  404: ErrorResponseSchema.describe('Usuario no encontrado'),
  409: ErrorResponseSchema.describe('Correo electrónico ya registrado'),
  422: ErrorResponseSchema.describe('Violación de reglas de registro'),
  429: ErrorResponseSchema.describe('Demasiados intentos; incluye cabecera Retry-After'),
};

export const AuthApi = {
  register: {
    tags: TAG,
    summary: 'Registrar nuevo usuario institucional',
    description: 'Registra un usuario institucional con correo @escuelaing.edu.co o @mail.escuelaing.edu.co y aceptación obligatoria de Habeas Data.',
    body: RegisterRequestSchema,
    response: {
      201: RegisterResponseSchema,
      400: errors[400],
      403: errors[403],
      409: errors[409],
      422: errors[422],
      429: errors[429],
    },
  },

  login: {
    tags: TAG,
    summary: 'Iniciar sesión y generar credenciales seguras',
    description: 'Autentica credenciales con Argon2id, genera access token JWT y refresh token rotativo con protección contra fuerza bruta.',
    body: LoginRequestSchema,
    response: {
      200: LoginResponseSchema,
      400: errors[400],
      401: errors[401],
      403: errors[403],
      429: errors[429],
    },
  },

  logout: {
    tags: TAG,
    summary: 'Cerrar sesión y revocar credenciales',
    description: 'Revoca el refresh token activo y limpia las cookies HttpOnly de sesión.',
    response: {
      200: MessageResponseSchema,
    },
  },

  refresh: {
    tags: TAG,
    summary: 'Renovar token de acceso (Refresh Token Rotation)',
    description: 'Emite un nuevo token de acceso y un nuevo refresh token, invalidando el token anterior.',
    body: RefreshTokenRequestSchema,
    response: {
      200: RefreshTokenResponseSchema,
      401: errors[401],
      429: errors[429],
    },
  },

  forgotPassword: {
    tags: TAG,
    summary: 'Solicitar recuperación de contraseña',
    description: 'Genera un token de un solo uso con vigencia de 1 hora enviado al correo institucional.',
    body: ForgotPasswordRequestSchema,
    response: {
      200: MessageResponseSchema,
      403: errors[403],
      429: errors[429],
    },
  },

  resetPassword: {
    tags: TAG,
    summary: 'Restablecer contraseña con token de un solo uso',
    description: 'Valida el token de recuperación, actualiza la contraseña con Argon2id y revoca sesiones previas.',
    body: ResetPasswordRequestSchema,
    response: {
      200: MessageResponseSchema,
      400: errors[400],
      403: errors[403],
      429: errors[429],
    },
  },

  verifyEmail: {
    tags: TAG,
    summary: 'Verificar enlace de activación de cuenta',
    description: 'Activa formalmente la cuenta institucional permitiendo el acceso a acciones privilegiadas.',
    body: VerifyEmailRequestSchema,
    response: {
      200: MessageResponseSchema,
      403: errors[403],
      404: errors[404],
      429: errors[429],
    },
  },

  resendVerification: {
    tags: TAG,
    summary: 'Reenviar enlace de verificación de correo',
    description: 'Genera y envía un nuevo token de verificación si la cuenta aún no ha sido confirmada.',
    body: ResendVerificationRequestSchema,
    response: {
      200: MessageResponseSchema,
      403: errors[403],
      404: errors[404],
      422: errors[422],
      429: errors[429],
    },
  },

  me: {
    tags: TAG,
    summary: 'Consultar perfil del usuario autenticado',
    security: bearer,
    response: {
      200: UserResponseSchema,
      401: errors[401],
      404: errors[404],
    },
  },
} as const;

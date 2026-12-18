import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { AuthApi } from '../controllers/docs/auth.api';
import type { AuthController } from '../controllers/auth.controller';
import { UnauthorizedException } from '../../../shared/errors/app.exception';
import type {
  ForgotPasswordRequestDTO,
  LoginRequestDTO,
  RefreshTokenRequestDTO,
  RegisterRequestDTO,
  ResendVerificationRequestDTO,
  ResetPasswordRequestDTO,
  VerifyEmailRequestDTO,
} from '../models/dto/request/auth.request.dto';

/** Preserves this module's custom 401 message; JWT verification is handled by the shared plugin. */
const requireAuth = async (request: FastifyRequest) => {
  if (!request.actor) {
    throw new UnauthorizedException('Token de autenticación inválido o ausente.');
  }
};

export function authRoutes(controller: AuthController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    app.post<{ Body: RegisterRequestDTO }>('/register', { schema: AuthApi.register }, controller.register);
    app.post<{ Body: LoginRequestDTO }>('/login', { schema: AuthApi.login }, controller.login);
    app.post<{ Body?: RefreshTokenRequestDTO }>('/logout', { schema: AuthApi.logout }, controller.logout);
    app.post<{ Body: RefreshTokenRequestDTO }>('/refresh', { schema: AuthApi.refresh }, controller.refresh);
    app.post<{ Body: ForgotPasswordRequestDTO }>(
      '/forgot-password',
      { schema: AuthApi.forgotPassword },
      controller.forgotPassword,
    );
    app.post<{ Body: ResetPasswordRequestDTO }>(
      '/reset-password',
      { schema: AuthApi.resetPassword },
      controller.resetPassword,
    );
    app.post<{ Body: VerifyEmailRequestDTO }>(
      '/verify-email',
      { schema: AuthApi.verifyEmail },
      controller.verifyEmail,
    );
    app.post<{ Body: ResendVerificationRequestDTO }>(
      '/resend-verification',
      { schema: AuthApi.resendVerification },
      controller.resendVerification,
    );
    app.get('/me', { schema: AuthApi.me, preHandler: requireAuth }, controller.me);
  };
}

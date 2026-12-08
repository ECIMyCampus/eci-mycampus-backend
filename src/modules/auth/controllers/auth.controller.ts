import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthMapper } from '../mappers/auth.mapper';
import type {
  ForgotPasswordRequestDTO,
  LoginRequestDTO,
  RefreshTokenRequestDTO,
  RegisterRequestDTO,
  ResendVerificationRequestDTO,
  ResetPasswordRequestDTO,
  VerifyEmailRequestDTO,
} from '../models/dto/request/auth.request.dto';
import { currentActor } from '../../../shared/security/auth.guard';
import type { JwtClaims } from '../../../shared/security/identity';
import { computeSessionCookieMaxAgeSeconds } from '../models/domain/session-policy';
import type { IAuthService } from '../services/auth.service';
import { UnauthorizedException } from '../../../shared/errors/app.exception';

export class AuthController {
  constructor(
    private readonly authService: IAuthService,
    private readonly mapper: AuthMapper,
    private readonly isProduction = false,
  ) {}

  register = async (request: FastifyRequest<{ Body: RegisterRequestDTO }>, reply: FastifyReply) => {
    const { user } = await this.authService.register(
      this.mapper.toRegistration(request.body),
      request.ip,
    );

    return reply.status(201).send({
      message: 'Usuario registrado exitosamente. Se ha generado su cuenta institucional.',
      user: this.mapper.toResponse(user),
    });
  };

  login = async (request: FastifyRequest<{ Body: LoginRequestDTO }>, reply: FastifyReply) => {
    const { user, refreshToken, expiresAt, issuedAt } = await this.authService.login({
      email: request.body.email,
      password: request.body.password,
      ipAddress: request.ip,
    });

    const claims: JwtClaims = {
      id: user.id!,
      email: user.email,
      role: user.role,
      facultyId: user.facultyId,
      isAuthorizedOrganizer: user.isAuthorizedOrganizer,
      fullName: user.fullName,
    };
    const token = await reply.jwtSign(claims, { expiresIn: '15m' });

    reply.setCookie('refreshToken', refreshToken, {
      path: '/api/v1/auth',
      httpOnly: true,
      secure: this.isProduction,
      sameSite: 'lax',
      maxAge: computeSessionCookieMaxAgeSeconds(expiresAt, issuedAt),
    });

    return reply.status(200).send({
      token,
      refreshToken,
      user: this.mapper.toResponse(user),
    });
  };

  logout = async (request: FastifyRequest<{ Body?: RefreshTokenRequestDTO }>, reply: FastifyReply) => {
    const cookies = request.cookies as Record<string, string> | undefined;
    const tokenFromCookie = cookies?.refreshToken;
    const tokenFromBody = request.body?.refreshToken;
    const refreshToken = tokenFromCookie || tokenFromBody;
    const actor = request.actor;

    await this.authService.logout(refreshToken, actor?.id, request.ip);

    reply.clearCookie('refreshToken', {
      path: '/api/v1/auth',
      httpOnly: true,
      secure: this.isProduction,
      sameSite: 'lax',
    });
    return reply.status(200).send({ message: 'Sesión cerrada exitosamente.' });
  };

  refresh = async (request: FastifyRequest<{ Body: RefreshTokenRequestDTO }>, reply: FastifyReply) => {
    const cookies = request.cookies as Record<string, string> | undefined;
    const tokenFromCookie = cookies?.refreshToken;
    const tokenFromBody = request.body?.refreshToken;
    const token = tokenFromCookie || tokenFromBody;

    if (!token) {
      throw new UnauthorizedException('Token de renovación ausente.');
    }

    const { user, newRefreshToken, expiresAt, issuedAt } = await this.authService.refreshToken(token);
    const claims: JwtClaims = {
      id: user.id!,
      email: user.email,
      role: user.role,
      facultyId: user.facultyId,
      isAuthorizedOrganizer: user.isAuthorizedOrganizer,
      fullName: user.fullName,
    };
    const newAccessToken = await reply.jwtSign(claims, { expiresIn: '15m' });

    reply.setCookie('refreshToken', newRefreshToken, {
      path: '/api/v1/auth',
      httpOnly: true,
      secure: this.isProduction,
      sameSite: 'lax',
      maxAge: computeSessionCookieMaxAgeSeconds(expiresAt, issuedAt),
    });

    return reply.status(200).send({
      token: newAccessToken,
      refreshToken: newRefreshToken,
    });
  };

  forgotPassword = async (request: FastifyRequest<{ Body: ForgotPasswordRequestDTO }>, reply: FastifyReply) => {
    await this.authService.forgotPassword(request.body.email, request.ip);
    return reply.status(200).send({
      message: 'Si el correo electrónico está registrado, se ha enviado un enlace de recuperación.',
    });
  };

  resetPassword = async (request: FastifyRequest<{ Body: ResetPasswordRequestDTO }>, reply: FastifyReply) => {
    await this.authService.resetPassword(request.body.token, request.body.newPassword, request.ip);
    return reply.status(200).send({
      message: 'Contraseña actualizada exitosamente. Por favor inicie sesión con su nueva clave.',
    });
  };

  verifyEmail = async (request: FastifyRequest<{ Body: VerifyEmailRequestDTO }>, reply: FastifyReply) => {
    await this.authService.verifyEmail(request.body.token, request.ip);
    return reply.status(200).send({
      message: 'Correo institucional verificado exitosamente. Su cuenta está activa.',
    });
  };

  resendVerification = async (
    request: FastifyRequest<{ Body: ResendVerificationRequestDTO }>,
    reply: FastifyReply,
  ) => {
    await this.authService.resendVerification(request.body.email, request.ip);
    return reply.status(200).send({
      message: 'Se ha reenviado el enlace de activación a su correo institucional.',
    });
  };

  me = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await this.authService.getUserById(currentActor(request).id);
    return reply.status(200).send(this.mapper.toResponse(user));
  };
}

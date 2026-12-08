import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { UnauthorizedException } from '../../../shared/errors/app.exception';
import type { JwtClaims } from '../../../shared/security/identity';
import type { AuthMapper } from '../mappers/auth.mapper';
import { computeSessionCookieMaxAgeSeconds } from '../models/domain/session-policy';
import type { User } from '../models/domain/user';
import {
  FLOW_COOKIE,
  FLOW_COOKIE_PATH,
  FLOW_TTL_SECONDS,
  PENDING_COOKIE,
  PENDING_TTL_SECONDS,
  decodeFlow,
  decodePending,
  encodeFlow,
  encodePending,
} from './flow-cookie';
import { PendingSessionExpiredError, type MicrosoftAuthService } from './microsoft-auth.service';
import type { MicrosoftAccessError } from './microsoft.types';
import { safeReturnPath } from './return-path';

export const StartQuerySchema = z.object({ volver: z.string().max(512).optional() });

export const CallbackQuerySchema = z.object({
  code: z.string().max(4096).optional(),
  state: z.string().max(512).optional(),
  error: z.string().max(128).optional(),
  // Microsoft también manda `error_description`; no se usa ni se muestra a la persona.
  error_description: z.string().max(2048).optional(),
});

export const AcceptBodySchema = z
  .object({
    aceptacion: z.boolean(),
    version: z.string().min(1).max(32),
    volver: z.string().max(512).optional(),
  })
  .strict();

export type StartQuery = z.infer<typeof StartQuerySchema>;
export type CallbackQuery = z.infer<typeof CallbackQuerySchema>;
export type AcceptBody = z.infer<typeof AcceptBodySchema>;

export class MicrosoftAuthController {
  constructor(
    /** `null` si falta la configuración de Microsoft: el acceso responde con el aviso de servicio y no falla. */
    private readonly service: MicrosoftAuthService | null,
    private readonly mapper: AuthMapper,
    private readonly isProduction: boolean,
  ) {}

  private cookieOptions(maxAge: number) {
    return { path: FLOW_COOKIE_PATH, httpOnly: true, secure: this.isProduction, sameSite: 'lax' as const, signed: true, maxAge };
  }

  private clearFlowCookies(reply: FastifyReply) {
    const options = { path: FLOW_COOKIE_PATH, httpOnly: true, secure: this.isProduction, sameSite: 'lax' as const };
    reply.clearCookie(FLOW_COOKIE, options);
    reply.clearCookie(PENDING_COOKIE, options);
  }

  private redirectToLogin(reply: FastifyReply, error: MicrosoftAccessError) {
    this.clearFlowCookies(reply);
    return reply.redirect(`/login?error=${error}`);
  }

  private readSigned(request: FastifyRequest, name: string): string | undefined {
    const raw = (request.cookies as Record<string, string | undefined> | undefined)?.[name];
    if (!raw) return undefined;
    const result = request.unsignCookie(raw);
    return result.valid && result.value ? result.value : undefined;
  }

  private async setSession(
    reply: FastifyReply,
    user: User,
    refreshToken: string,
    expiresAt: Date,
    issuedAt: Date,
  ) {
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
    return token;
  }

  /** `GET /auth/microsoft`: guarda state, nonce y PKCE en una cookie firmada y manda a la persona a Microsoft. */
  start = async (request: FastifyRequest<{ Querystring: StartQuery }>, reply: FastifyReply) => {
    if (!this.service) return this.redirectToLogin(reply, 'servicio');

    const { authorizationUrl, flow } = this.service.begin(request.query.volver);
    reply.setCookie(FLOW_COOKIE, encodeFlow(flow), this.cookieOptions(FLOW_TTL_SECONDS));
    return reply.redirect(authorizationUrl);
  };

  /** `GET /auth/microsoft/callback`: Microsoft devuelve a la persona; aquí se decide si entra, bienvenida o error. */
  callback = async (request: FastifyRequest<{ Querystring: CallbackQuery }>, reply: FastifyReply) => {
    if (!this.service) return this.redirectToLogin(reply, 'servicio');

    const { code, state, error } = request.query;
    const flow = decodeFlow(this.readSigned(request, FLOW_COOKIE));
    // El intento se usa una sola vez: la cookie se borra pase lo que pase.
    reply.clearCookie(FLOW_COOKIE, { path: FLOW_COOKIE_PATH, httpOnly: true, secure: this.isProduction, sameSite: 'lax' });

    const outcome = await this.service.complete({ code, state, error, flow, ipAddress: request.ip });

    if (outcome.kind === 'error') return this.redirectToLogin(reply, outcome.error);

    if (outcome.kind === 'welcome') {
      reply.setCookie(PENDING_COOKIE, encodePending(outcome.pending), this.cookieOptions(PENDING_TTL_SECONDS));
      return reply.redirect(`/bienvenida?volver=${encodeURIComponent(outcome.volver)}`);
    }

    await this.setSession(reply, outcome.user, outcome.refreshToken, outcome.expiresAt, outcome.issuedAt);
    return reply.redirect(outcome.volver);
  };

  /** `POST /auth/microsoft/aceptar`: con la aceptación expresa se crea el perfil y se abre la sesión. */
  accept = async (request: FastifyRequest<{ Body: AcceptBody }>, reply: FastifyReply) => {
    if (!this.service) throw new UnauthorizedException('El acceso con Microsoft no está disponible.');
    const pending = decodePending(this.readSigned(request, PENDING_COOKIE));

    let result;
    try {
      result = await this.service.accept({
        pending,
        aceptacion: request.body.aceptacion,
        version: request.body.version,
        ipAddress: request.ip,
      });
    } catch (error) {
      if (error instanceof PendingSessionExpiredError) {
        throw new UnauthorizedException('Tu sesión de bienvenida caducó. Inicia sesión de nuevo.');
      }
      throw error;
    }

    this.clearFlowCookies(reply);
    const token = await this.setSession(reply, result.user, result.refreshToken, result.expiresAt, result.issuedAt);
    // `volver` del cuerpo solo se usa si coincide con una ruta interna válida; si no, el que guardó el servidor.
    return reply.status(200).send({
      token,
      user: this.mapper.toResponse(result.user),
      volver: request.body.volver ? safeReturnPath(request.body.volver) : result.volver,
    });
  };
}

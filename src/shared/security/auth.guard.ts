import fp from 'fastify-plugin';
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { ForbiddenException, UnauthorizedException } from '../errors/app.exception';
import {
  computeIsAuthorizedOrganizer,
  hasCapability,
  JwtClaimsSchema,
  mapLegacyRoleToAuthz,
  normalizeCapabilities,
  projectCompatibilityRole,
  type Actor,
  type ActorSessionVerifier,
  type JwtClaims,
  type UserCapability,
  type UserRole,
} from './identity';
import { markAuthGuard } from './openapi-security';

declare module 'fastify' {
  interface FastifyRequest {
    /** Usuario autenticado o `null` si la petición es anónima. */
    actor: Actor | null;
  }
}

export interface AuthenticationPluginOptions {
  /**
   * Authoritative persisted user session lookup (`isActive`, `tokenVersion`, `affiliation`, `permissions`).
   * Must be supplied in production/runtime containers to enforce immediate CI-08 revocation.
   */
  verifyActorSession?: ActorSessionVerifier;
}

function actorFromClaimsWithoutVerifier(claims: JwtClaims): Actor {
  if (claims.affiliation !== undefined || claims.permissions !== undefined) {
    const legacy = claims.role
      ? mapLegacyRoleToAuthz(claims.role, claims.email ?? undefined, Boolean(claims.isAuthorizedOrganizer))
      : undefined;
    const affiliation = claims.affiliation ?? legacy?.affiliation ?? 'ESTUDIANTE';
    const permissions = normalizeCapabilities(claims.permissions ?? legacy?.capabilities ?? []);
    return {
      id: claims.id,
      email: claims.email ?? null,
      fullName: claims.fullName ?? null,
      affiliation,
      permissions,
      tokenVersion: claims.tokenVersion ?? 0,
      role: claims.role ?? projectCompatibilityRole(affiliation, permissions),
      facultyId: claims.facultyId ?? null,
      isAuthorizedOrganizer: claims.isAuthorizedOrganizer ?? computeIsAuthorizedOrganizer(permissions),
    };
  }

  // Fallback solely for isolated module unit tests without a DB-backed session verifier.
  const role = claims.role ?? 'ESTUDIANTE';
  const mapped = mapLegacyRoleToAuthz(role, claims.email ?? undefined, Boolean(claims.isAuthorizedOrganizer));
  return {
    id: claims.id,
    email: claims.email ?? null,
    fullName: claims.fullName ?? null,
    affiliation: mapped.affiliation,
    permissions: mapped.capabilities,
    tokenVersion: claims.tokenVersion ?? 0,
    role,
    facultyId: claims.facultyId ?? null,
    isAuthorizedOrganizer: claims.isAuthorizedOrganizer ?? computeIsAuthorizedOrganizer(mapped.capabilities),
  };
}

/**
 * Builds JWT authentication middleware with fail-closed Bearer validation and live
 * `isActive` + `tokenVersion` verification when a session verifier is configured (CI-08).
 */
export function createAuthenticationPlugin(options: AuthenticationPluginOptions = {}) {
  const verifyActorSession = options.verifyActorSession;

  return fp(async (fastify) => {
    fastify.decorateRequest('actor', null);

    fastify.addHook('onRequest', async (request) => {
      const authorizationHeader = request.headers.authorization;
      if (authorizationHeader === undefined) return;

      if (typeof authorizationHeader !== 'string' || !/^Bearer\s+\S+$/.test(authorizationHeader.trim())) {
        request.log.warn({ reason: 'malformed_authorization_header' }, 'Rejected malformed authorization header');
        throw new UnauthorizedException('Token de autenticación inválido o expirado.');
      }

      let claims: JwtClaims;
      try {
        claims = JwtClaimsSchema.parse(await request.jwtVerify());
      } catch {
        request.log.warn({ reason: 'invalid_or_expired_jwt' }, 'Rejected invalid or expired JWT');
        throw new UnauthorizedException('Token de autenticación inválido o expirado.');
      }

      if (!verifyActorSession) {
        request.actor = actorFromClaimsWithoutVerifier(claims);
        return;
      }

      if (typeof claims.tokenVersion !== 'number') {
        request.log.warn({ reason: 'missing_token_version', userId: claims.id }, 'Rejected JWT without tokenVersion');
        throw new UnauthorizedException('Token de autenticación inválido o expirado.');
      }

      let sessionState: Awaited<ReturnType<ActorSessionVerifier>>;
      try {
        sessionState = await verifyActorSession(claims.id);
      } catch (err) {
        // Fail closed if persisted revocation check cannot verify user state.
        request.log.error({ err, userId: claims.id }, 'Failed persisted session verification (fail-closed)');
        throw new UnauthorizedException('Token de autenticación inválido o expirado.');
      }

      if (!sessionState || !sessionState.isActive || sessionState.tokenVersion !== claims.tokenVersion) {
        request.log.warn(
          {
            reason: !sessionState ? 'user_not_found' : !sessionState.isActive ? 'user_inactive' : 'token_version_mismatch',
            userId: claims.id,
          },
          'Rejected revoked or inactive actor session',
        );
        throw new UnauthorizedException('Sesión revocada o cuenta inactiva.');
      }

      const permissions = normalizeCapabilities(sessionState.permissions);
      request.actor = {
        id: sessionState.id,
        email: claims.email ?? null,
        fullName: claims.fullName ?? null,
        affiliation: sessionState.affiliation,
        permissions,
        tokenVersion: sessionState.tokenVersion,
        role: projectCompatibilityRole(sessionState.affiliation, permissions),
        facultyId: claims.facultyId ?? null,
        isAuthorizedOrganizer: computeIsAuthorizedOrganizer(permissions),
      };
    });
  });
}

export const authenticationPlugin = createAuthenticationPlugin();

/** Guard equivalente a `isAuthenticated()`. */
export const requireAuth: preHandlerAsyncHookHandler = markAuthGuard(
  async (request: FastifyRequest, _reply: FastifyReply) => {
    if (!request.actor) throw new UnauthorizedException();
  },
);

export { hasCapability };

/** Rejects anonymous requests (`401`) and guest tokens (`INVITADO` -> `403`). */
export const requireCommunityMember: preHandlerAsyncHookHandler = markAuthGuard(
  async (request: FastifyRequest, _reply: FastifyReply) => {
    if (!request.actor) throw new UnauthorizedException();
    if (request.actor.role === 'INVITADO') {
      throw new ForbiddenException('Las cuentas de invitado no pueden ejecutar esta acción.', 'ACCESS_DENIED');
    }
  },
);

/** Guard based on persisted user capabilities (`PUBLICADOR`, `APROBADOR`, `ADMINISTRADOR`). */
export function requireCapabilities(...capabilities: UserCapability[]): preHandlerAsyncHookHandler {
  return markAuthGuard(async (request: FastifyRequest) => {
    if (!request.actor) throw new UnauthorizedException();
    if (!hasCapability(request.actor, ...capabilities)) {
      const onlyAdmin = capabilities.length === 1 && capabilities[0] === 'ADMINISTRADOR';
      throw new ForbiddenException(
        onlyAdmin
          ? 'Solo los administradores pueden hacer esto.'
          : `Esta acción requiere una de las capacidades: ${capabilities.join(', ')}.`,
        'ACCESS_DENIED',
      );
    }
  });
}

/** Guard RBAC heredado para módulos pendientes de migración en PR-1.5A..C. */
export function requireRoles(...roles: UserRole[]): preHandlerAsyncHookHandler {
  const allowed = new Set(roles);
  return markAuthGuard(async (request: FastifyRequest) => {
    if (!request.actor) throw new UnauthorizedException();
    if (!allowed.has(request.actor.role)) {
      throw new ForbiddenException(`Esta acción requiere uno de los roles: ${roles.join(', ')}.`);
    }
  });
}

/** Devuelve el actor autenticado. Usar solo en rutas protegidas por un guard. */
export function currentActor(request: FastifyRequest): Actor {
  if (!request.actor) throw new UnauthorizedException();
  return request.actor;
}

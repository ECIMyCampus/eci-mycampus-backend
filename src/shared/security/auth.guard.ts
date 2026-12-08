import fp from 'fastify-plugin';
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { ForbiddenException, UnauthorizedException } from '../errors/app.exception';
import { JwtClaimsSchema, type Actor, type UserRole } from './identity';
import { markAuthGuard } from './openapi-security';

declare module 'fastify' {
  interface FastifyRequest {
    /** Usuario autenticado o `null` si la petición es anónima. */
    actor: Actor | null;
  }
}

/**
 * Validates optional JWT Bearer credentials on every request.
 * Unauthenticated requests without an Authorization header continue with `actor = null`;
 * malformed, incomplete, expired, or invalid Bearer credentials fail with 401
 * without falling back to anonymous access or leaking token details.
 */
export const authenticationPlugin = fp(async (fastify) => {
  fastify.decorateRequest('actor', null);

  fastify.addHook('onRequest', async (request) => {
    const authorizationHeader = request.headers.authorization;
    if (authorizationHeader === undefined) return;

    if (typeof authorizationHeader !== 'string' || !/^Bearer\s+\S+$/.test(authorizationHeader.trim())) {
      request.log.warn({ reason: 'malformed_authorization_header' }, 'Rejected malformed authorization header');
      throw new UnauthorizedException('Token de autenticación inválido o expirado.');
    }

    try {
      const claims = JwtClaimsSchema.parse(await request.jwtVerify());
      request.actor = {
        id: claims.id,
        email: claims.email ?? null,
        fullName: claims.fullName ?? null,
        role: claims.role,
        facultyId: claims.facultyId ?? null,
        isAuthorizedOrganizer: claims.isAuthorizedOrganizer ?? false,
      };
    } catch {
      request.log.warn({ reason: 'invalid_or_expired_jwt' }, 'Rejected invalid or expired JWT');
      throw new UnauthorizedException('Token de autenticación inválido o expirado.');
    }
  });
});

/** Guard equivalente a `isAuthenticated()`. */
export const requireAuth: preHandlerAsyncHookHandler = markAuthGuard(
  async (request: FastifyRequest, _reply: FastifyReply) => {
    if (!request.actor) throw new UnauthorizedException();
  },
);

/** Guard RBAC equivalente a `@PreAuthorize("hasAnyRole(...)")`. */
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

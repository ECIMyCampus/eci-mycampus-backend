import fp from 'fastify-plugin';
import type { FastifyRequest } from 'fastify';

/** Regla genérica de límite de intentos dentro de una ventana temporal. */
export interface RateLimitRule {
  max: number;
  windowSeconds: number;
}

/** Alias de compatibilidad para el límite estricto de autenticación. */
export type AuthRateLimit = RateLimitRule;

export interface RateLimitPolicies {
  global?: RateLimitRule;
  auth?: RateLimitRule;
  refresh?: RateLimitRule;
  registration?: RateLimitRule;
  admin?: RateLimitRule;
  selfDataExport?: RateLimitRule;
}

export const DEFAULT_GLOBAL_RATE_LIMIT: RateLimitRule = { max: 100, windowSeconds: 60 };
export const DEFAULT_AUTH_RATE_LIMIT: AuthRateLimit = { max: 10, windowSeconds: 60 };
export const DEFAULT_REFRESH_RATE_LIMIT: RateLimitRule = { max: 30, windowSeconds: 60 };
export const DEFAULT_REGISTRATION_RATE_LIMIT: RateLimitRule = { max: 20, windowSeconds: 60 };
export const DEFAULT_ADMIN_RATE_LIMIT: RateLimitRule = { max: 60, windowSeconds: 60 };
export const DEFAULT_SELF_DATA_EXPORT_RATE_LIMIT: RateLimitRule = { max: 5, windowSeconds: 60 };

/**
 * Rutas con límite estricto de autenticación:
 * - login, reset-password y verify-email: adivinar contraseñas o tokens.
 * - register, forgot-password y resend-verification: además envían correos y crean cuentas.
 */
const STRICT_AUTH_ROUTES = new Set([
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/register',
  'POST /api/v1/auth/forgot-password',
  'POST /api/v1/auth/reset-password',
  'POST /api/v1/auth/resend-verification',
  'POST /api/v1/auth/verify-email',
  // Acceso con Microsoft: cada intento abre una sesión de flujo y llama a Microsoft.
  'GET /api/v1/auth/microsoft',
  'GET /api/v1/auth/microsoft/callback',
  'POST /api/v1/auth/microsoft/aceptar',
  'POST /api/v1/auth/microsoft/accept',
]);

const REFRESH_ROUTE = 'POST /api/v1/auth/refresh';

const REGISTRATION_ROUTES = new Set([
  'POST /api/v1/events/:id/register',
  'POST /api/v1/events/:id/registrations',
  'DELETE /api/v1/events/:id/registrations/me',
  'POST /api/v1/registrations/events/:id',
  'DELETE /api/v1/registrations/events/:id',
  'POST /api/v1/registrations/events/:id/cancel',
]);

const SELF_DATA_EXPORT_ROUTE = 'GET /api/v1/users/me/data';
const ADMIN_ROUTE_PREFIX = '/api/v1/admin/';

function normalizePolicies(input: AuthRateLimit | RateLimitPolicies): Required<RateLimitPolicies> {
  if ('max' in input) {
    return {
      global: DEFAULT_GLOBAL_RATE_LIMIT,
      auth: input,
      refresh: DEFAULT_REFRESH_RATE_LIMIT,
      registration: DEFAULT_REGISTRATION_RATE_LIMIT,
      admin: DEFAULT_ADMIN_RATE_LIMIT,
      selfDataExport: DEFAULT_SELF_DATA_EXPORT_RATE_LIMIT,
    };
  }
  return {
    global: input.global ?? DEFAULT_GLOBAL_RATE_LIMIT,
    auth: input.auth ?? DEFAULT_AUTH_RATE_LIMIT,
    refresh: input.refresh ?? DEFAULT_REFRESH_RATE_LIMIT,
    registration: input.registration ?? DEFAULT_REGISTRATION_RATE_LIMIT,
    admin: input.admin ?? DEFAULT_ADMIN_RATE_LIMIT,
    selfDataExport: input.selfDataExport ?? DEFAULT_SELF_DATA_EXPORT_RATE_LIMIT,
  };
}

function loginKeyGenerator(request: FastifyRequest): string {
  const body = request.body as { email?: unknown } | undefined;
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  return email ? `login:${request.ip}:${email}` : `login:${request.ip}`;
}

/**
 * Aplica límites granulares por ruta (auth, refresh e inscripciones), por encima del límite global.
 * Debe registrarse ANTES de `@fastify/rate-limit`, que lee la configuración de cada ruta al crearla.
 */
export const authRateLimitPlugin = (input: AuthRateLimit | RateLimitPolicies) => {
  const policies = normalizePolicies(input);

  return fp(async (fastify) => {
    fastify.addHook('onRoute', (route) => {
      const methods = ([] as string[]).concat(route.method as string | string[]);
      const existingConfig = route.config as Record<string, unknown> | undefined;

      const isLogin = methods.some((m) => `${m} ${route.url}` === 'POST /api/v1/auth/login');
      if (isLogin) {
        route.config = {
          ...existingConfig,
          rateLimit: {
            max: policies.auth.max,
            timeWindow: policies.auth.windowSeconds * 1000,
            keyGenerator: loginKeyGenerator,
          },
        };
        return;
      }

      if (methods.some((m) => STRICT_AUTH_ROUTES.has(`${m} ${route.url}`))) {
        route.config = {
          ...existingConfig,
          rateLimit: {
            max: policies.auth.max,
            timeWindow: policies.auth.windowSeconds * 1000,
            keyGenerator: (req: FastifyRequest) => `auth:${req.url}:${req.ip}`,
          },
        };
        return;
      }

      if (methods.some((m) => `${m} ${route.url}` === REFRESH_ROUTE)) {
        route.config = {
          ...existingConfig,
          rateLimit: {
            max: policies.refresh.max,
            timeWindow: policies.refresh.windowSeconds * 1000,
            keyGenerator: (req: FastifyRequest) => `refresh:${req.ip}`,
          },
        };
        return;
      }

      if (methods.some((m) => REGISTRATION_ROUTES.has(`${m} ${route.url}`))) {
        route.config = {
          ...existingConfig,
          rateLimit: {
            max: policies.registration.max,
            timeWindow: policies.registration.windowSeconds * 1000,
            keyGenerator: (req: FastifyRequest) => `reg:${req.actor?.id ?? req.ip}`,
          },
        };
        return;
      }

      if (methods.some((m) => `${m} ${route.url}` === SELF_DATA_EXPORT_ROUTE)) {
        route.config = {
          ...existingConfig,
          rateLimit: {
            max: policies.selfDataExport.max,
            timeWindow: policies.selfDataExport.windowSeconds * 1000,
            keyGenerator: (req: FastifyRequest) => `self-export:${req.actor?.id ?? req.ip}`,
          },
        };
        return;
      }

      if (route.url.startsWith(ADMIN_ROUTE_PREFIX)) {
        route.config = {
          ...existingConfig,
          rateLimit: {
            max: policies.admin.max,
            timeWindow: policies.admin.windowSeconds * 1000,
            keyGenerator: (req: FastifyRequest) => `admin:${req.actor?.id ?? req.ip}`,
          },
        };
      }
    });
  });
};

import fp from 'fastify-plugin';
import type { FastifyRequest } from 'fastify';

/** Generic rate-limit rule within a time window. */
export interface RateLimitRule {
  max: number;
  windowSeconds: number;
}

/** Compatibility alias for strict authentication rate limits. */
export type AuthRateLimit = RateLimitRule;

export interface RateLimitPolicies {
  global?: RateLimitRule;
  auth?: RateLimitRule;
  refresh?: RateLimitRule;
  registration?: RateLimitRule;
  admin?: RateLimitRule;
  selfDataExport?: RateLimitRule;
  sensitiveWrite?: RateLimitRule;
  preAuth?: RateLimitRule;
}

export const DEFAULT_GLOBAL_RATE_LIMIT: RateLimitRule = { max: 100, windowSeconds: 60 };
export const DEFAULT_AUTH_RATE_LIMIT: AuthRateLimit = { max: 10, windowSeconds: 60 };
export const DEFAULT_REFRESH_RATE_LIMIT: RateLimitRule = { max: 20, windowSeconds: 60 };
export const DEFAULT_REGISTRATION_RATE_LIMIT: RateLimitRule = { max: 20, windowSeconds: 60 };
export const DEFAULT_ADMIN_RATE_LIMIT: RateLimitRule = { max: 60, windowSeconds: 60 };
export const DEFAULT_SELF_DATA_EXPORT_RATE_LIMIT: RateLimitRule = { max: 5, windowSeconds: 60 };
export const DEFAULT_SENSITIVE_WRITE_RATE_LIMIT: RateLimitRule = { max: 30, windowSeconds: 60 };
export const DEFAULT_PRE_AUTH_RATE_LIMIT: RateLimitRule = { max: 500, windowSeconds: 60 };

/**
 * Routes enforcing strict authentication rate limits:
 * - login, reset-password, and verify-email: protect against password/token guessing.
 * - register, forgot-password, and resend-verification: also dispatch emails and create accounts.
 */
export const STRICT_AUTH_ROUTES = new Set([
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/register',
  'POST /api/v1/auth/forgot-password',
  'POST /api/v1/auth/reset-password',
  'POST /api/v1/auth/resend-verification',
  'POST /api/v1/auth/verify-email',
  // Password change verifies current secret; cap tightly against credential guessing.
  'PATCH /api/v1/users/me/password',
  // Microsoft OIDC flow: each attempt initiates an upstream OIDC session and calls Microsoft.
  'GET /api/v1/auth/microsoft',
  'GET /api/v1/auth/microsoft/callback',
  'POST /api/v1/auth/microsoft/aceptar',
  'POST /api/v1/auth/microsoft/accept',
]);

export const REFRESH_ROUTE = 'POST /api/v1/auth/refresh';

export const REGISTRATION_ROUTES = new Set([
  'POST /api/v1/events/:id/register',
  'POST /api/v1/events/:id/registrations',
  'DELETE /api/v1/events/:id/registrations/me',
  'POST /api/v1/registrations/events/:id',
  'DELETE /api/v1/registrations/events/:id',
  'POST /api/v1/registrations/events/:id/cancel',
]);

export const SELF_DATA_EXPORT_ROUTE = 'GET /api/v1/users/me/data';
export const ADMIN_ROUTE_PREFIXES = [
  '/api/v1/admin/',
  '/api/v1/campus/admin/',
  '/api/v1/moderation/',
  '/api/v1/analytics/',
  '/api/v1/users/admin/',
];
export const ADMIN_EXACT_ROUTES = new Set([
  'GET /api/v1/users/admin',
  'PATCH /api/v1/events/:id/approve',
  'PATCH /api/v1/events/:id/reject',
]);
export const SENSITIVE_WRITE_ROUTES = new Set([
  // Events mutations & reports
  'POST /api/v1/events',
  'PUT /api/v1/events/:id',
  'PATCH /api/v1/events/:id',
  'PATCH /api/v1/events/:id/extend',
  'PATCH /api/v1/events/:id/cancel',
  'POST /api/v1/events/:id/cancel',
  'PATCH /api/v1/events/:id/relocate',
  'POST /api/v1/events/:id/duplicate',
  'POST /api/v1/events/:id/reports',
  'POST /api/v1/events/validate-poster',
  'POST /api/v1/events/poster-validations',
  // Auth session mutation
  'POST /api/v1/auth/logout',
  // User profile & photo mutations
  'PATCH /api/v1/users/me',
  'PATCH /api/v1/users/me/profile',
  'PUT /api/v1/users/me/photo',
  'DELETE /api/v1/users/me/photo',
  // Favorites mutations
  'POST /api/v1/registrations/favorites/:id',
  'DELETE /api/v1/registrations/favorites/:id',
  // Attendee CSV export containing PII
  'GET /api/v1/registrations/events/:id/attendees/export',
  // Check-in QR scans
  'POST /api/v1/checkin/scan',
  // Q&A real registered routes (prefix `/api/v1/qa`)
  'POST /api/v1/qa/events/:id/questions',
  'POST /api/v1/qa/questions/:questionId/answer',
  'PATCH /api/v1/qa/questions/:questionId/answer',
  'PATCH /api/v1/qa/questions/:questionId/visibility',
  // Notification mutations
  'PATCH /api/v1/notifications/:id/read',
  'PATCH /api/v1/notifications/read-all',
]);

function normalizePolicies(input: AuthRateLimit | RateLimitPolicies): Required<RateLimitPolicies> {
  if ('max' in input) {
    return {
      global: DEFAULT_GLOBAL_RATE_LIMIT,
      auth: input,
      refresh: DEFAULT_REFRESH_RATE_LIMIT,
      registration: DEFAULT_REGISTRATION_RATE_LIMIT,
      admin: DEFAULT_ADMIN_RATE_LIMIT,
      selfDataExport: DEFAULT_SELF_DATA_EXPORT_RATE_LIMIT,
      sensitiveWrite: DEFAULT_SENSITIVE_WRITE_RATE_LIMIT,
      preAuth: DEFAULT_PRE_AUTH_RATE_LIMIT,
    };
  }
  return {
    global: input.global ?? DEFAULT_GLOBAL_RATE_LIMIT,
    auth: input.auth ?? DEFAULT_AUTH_RATE_LIMIT,
    refresh: input.refresh ?? DEFAULT_REFRESH_RATE_LIMIT,
    registration: input.registration ?? DEFAULT_REGISTRATION_RATE_LIMIT,
    admin: input.admin ?? DEFAULT_ADMIN_RATE_LIMIT,
    selfDataExport: input.selfDataExport ?? DEFAULT_SELF_DATA_EXPORT_RATE_LIMIT,
    sensitiveWrite: input.sensitiveWrite ?? DEFAULT_SENSITIVE_WRITE_RATE_LIMIT,
    preAuth: input.preAuth ?? DEFAULT_PRE_AUTH_RATE_LIMIT,
  };
}

function loginKeyGenerator(request: FastifyRequest): string {
  const body = request.body as { email?: unknown } | undefined;
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  return email ? `login:${request.ip}:${email}` : `login:${request.ip}`;
}

/**
 * Applies granular per-route rate limits (auth, refresh, and registrations) above the global limit.
 * Must be registered BEFORE `@fastify/rate-limit`, which inspects route config during route registration.
 */
export const authRateLimitPlugin = (input: AuthRateLimit | RateLimitPolicies) => {
  const policies = normalizePolicies(input);

  return fp(async (fastify) => {
    fastify.addHook('onRoute', (route) => {
      const methods = ([] as string[]).concat(route.method as string | string[]);
      // Fastify registers an automatic HEAD twin that invokes the same GET handler; apply identical caps.
      const matchMethods = methods.map((m) => (m === 'HEAD' ? 'GET' : m));
      const existingConfig = route.config as Record<string, unknown> | undefined;

      const isLogin = matchMethods.some((m) => `${m} ${route.url}` === 'POST /api/v1/auth/login');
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

      if (matchMethods.some((m) => STRICT_AUTH_ROUTES.has(`${m} ${route.url}`))) {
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

      if (matchMethods.some((m) => `${m} ${route.url}` === REFRESH_ROUTE)) {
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

      if (matchMethods.some((m) => REGISTRATION_ROUTES.has(`${m} ${route.url}`))) {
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

      if (matchMethods.some((m) => `${m} ${route.url}` === SELF_DATA_EXPORT_ROUTE)) {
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

      if (matchMethods.some((m) => SENSITIVE_WRITE_ROUTES.has(`${m} ${route.url}`))) {
        route.config = {
          ...existingConfig,
          rateLimit: {
            max: policies.sensitiveWrite.max,
            timeWindow: policies.sensitiveWrite.windowSeconds * 1000,
            keyGenerator: (req: FastifyRequest) => `sensitive:${req.actor?.id ?? req.ip}`,
          },
        };
        return;
      }

      if (
        matchMethods.some((m) => ADMIN_EXACT_ROUTES.has(`${m} ${route.url}`)) ||
        ADMIN_ROUTE_PREFIXES.some((prefix) => route.url.startsWith(prefix))
      ) {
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

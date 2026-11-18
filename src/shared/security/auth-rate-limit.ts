import fp from 'fastify-plugin';

/** Límite de intentos para las rutas donde adivinar o abusar sale barato: credenciales y correos. */
export interface AuthRateLimit {
  /** Peticiones permitidas por IP dentro de la ventana. */
  max: number;
  windowSeconds: number;
}

/** Valor por defecto: 10 intentos por minuto y por IP. */
export const DEFAULT_AUTH_RATE_LIMIT: AuthRateLimit = { max: 10, windowSeconds: 60 };

/**
 * Rutas con límite estricto (método y URL completa).
 * - login, reset-password y verify-email: adivinar contraseñas o tokens.
 * - register, forgot-password y resend-verification: además envían correos y crean cuentas.
 * `refresh` no entra: la web lo usa al abrir cada página y al vencer el token de acceso.
 */
const STRICT_ROUTES = new Set([
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/register',
  'POST /api/v1/auth/forgot-password',
  'POST /api/v1/auth/reset-password',
  'POST /api/v1/auth/resend-verification',
  'POST /api/v1/auth/verify-email',
]);

/**
 * Aplica el límite estricto a las rutas sensibles de autenticación, por encima del límite global.
 * Debe registrarse ANTES de `@fastify/rate-limit`, que lee la configuración de cada ruta al crearla.
 */
export const authRateLimitPlugin = (limit: AuthRateLimit) =>
  fp(async (fastify) => {
    fastify.addHook('onRoute', (route) => {
      const methods = ([] as string[]).concat(route.method as string | string[]);
      if (!methods.some((method) => STRICT_ROUTES.has(`${method} ${route.url}`))) return;
      route.config = {
        ...(route.config as Record<string, unknown> | undefined),
        rateLimit: { max: limit.max, timeWindow: limit.windowSeconds * 1000 },
      };
    });
  });

import { z } from 'zod';
import {
  DEFAULT_AUTH_RATE_LIMIT,
  DEFAULT_GLOBAL_RATE_LIMIT,
  DEFAULT_REFRESH_RATE_LIMIT,
  DEFAULT_REGISTRATION_RATE_LIMIT,
  type AuthRateLimit,
  type RateLimitPolicies,
} from '../shared/security/auth-rate-limit';

/** Valor público de .env.example: válido para desarrollo local, nunca en producción. */
const EXAMPLE_JWT_SECRET = 'dev_jwt_secret_key_for_eci_mycampus_local_only';
const EXAMPLE_QR_HMAC_SECRET = 'dev_qr_hmac_secret_for_eci_mycampus_local_only';

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).optional(),
    PORT: z.coerce.number().int().positive().default(4000),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL es obligatoria'),
    JWT_SECRET: z.string({ error: 'JWT_SECRET es obligatorio' }).min(16),
    QR_HMAC_SECRET: z.string().min(16, 'QR_HMAC_SECRET debe tener al menos 16 caracteres').optional(),
    CORS_ORIGIN: z.string().optional(),
    TRUST_PROXY: z.enum(['true', 'false']).default('false'),
    RESEND_API_KEY: z.string().optional(),
    EMAIL_FROM: z.string().default('ECI-MyCampus <no-reply@ecimycampus.dev>'),
    // Límites de tasa configurables por ruta/contexto.
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(DEFAULT_AUTH_RATE_LIMIT.max),
    AUTH_RATE_LIMIT_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_AUTH_RATE_LIMIT.windowSeconds),
    GLOBAL_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(DEFAULT_GLOBAL_RATE_LIMIT.max),
    GLOBAL_RATE_LIMIT_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_GLOBAL_RATE_LIMIT.windowSeconds),
    REFRESH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(DEFAULT_REFRESH_RATE_LIMIT.max),
    REFRESH_RATE_LIMIT_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_REFRESH_RATE_LIMIT.windowSeconds),
    REGISTRATION_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(DEFAULT_REGISTRATION_RATE_LIMIT.max),
    REGISTRATION_RATE_LIMIT_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_REGISTRATION_RATE_LIMIT.windowSeconds),
    // Política de verificación de correo y registro local (H-02).
    REQUIRE_EMAIL_VERIFICATION: z.enum(['true', 'false']).optional(),
    ALLOW_LOCAL_REGISTRATION: z.enum(['true', 'false']).default('true'),
  })
  .superRefine((env, ctx) => {
    const isLocal = env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
    if (!isLocal && env.JWT_SECRET === EXAMPLE_JWT_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET no puede ser el valor de ejemplo salvo con NODE_ENV=development o test',
      });
    }
    if (!isLocal && !env.QR_HMAC_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['QR_HMAC_SECRET'],
        message: 'QR_HMAC_SECRET es obligatorio salvo con NODE_ENV=development o test',
      });
    }
    if (!isLocal && env.QR_HMAC_SECRET === EXAMPLE_QR_HMAC_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['QR_HMAC_SECRET'],
        message: 'QR_HMAC_SECRET no puede ser el valor de ejemplo salvo con NODE_ENV=development o test',
      });
    }
  });

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  qrHmacSecret?: string;
  corsOrigin: string[] | boolean;
  /** Actívalo solo detrás de un proxy que controle X-Forwarded-For, como el ingress de Azure. */
  trustProxy?: boolean;
  resendApiKey?: string;
  emailFrom: string;
  /** Límite estricto de intentos en autenticación (compatibilidad). */
  authRateLimit?: AuthRateLimit;
  /** Políticas granulares de rate limit (global, auth, refresh e inscripciones). */
  rateLimits?: RateLimitPolicies;
  /** Exige correo verificado antes de permitir login local. */
  requireEmailVerification?: boolean;
  /** Permite registro local por contraseña (puede desactivarse cuando solo se use Microsoft Entra ID). */
  allowLocalRegistration?: boolean;
}

/** Único lector de process.env: valida al arrancar (fail-fast) y devuelve configuración tipada. */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`[config] Variables de entorno inválidas -> ${issues}`);
  }
  const env = parsed.data;
  const nodeEnv = env.NODE_ENV ?? 'development';
  const authRateLimit: AuthRateLimit = {
    max: env.AUTH_RATE_LIMIT_MAX,
    windowSeconds: env.AUTH_RATE_LIMIT_WINDOW_SECONDS,
  };
  return {
    nodeEnv,
    port: env.PORT,
    databaseUrl: env.DATABASE_URL,
    jwtSecret: env.JWT_SECRET,
    qrHmacSecret: env.QR_HMAC_SECRET ?? EXAMPLE_QR_HMAC_SECRET,
    corsOrigin: resolveCorsOrigin(env.CORS_ORIGIN, env.NODE_ENV),
    trustProxy: env.TRUST_PROXY === 'true',
    resendApiKey: env.RESEND_API_KEY || undefined,
    emailFrom: env.EMAIL_FROM,
    authRateLimit,
    rateLimits: {
      global: { max: env.GLOBAL_RATE_LIMIT_MAX, windowSeconds: env.GLOBAL_RATE_LIMIT_WINDOW_SECONDS },
      auth: authRateLimit,
      refresh: { max: env.REFRESH_RATE_LIMIT_MAX, windowSeconds: env.REFRESH_RATE_LIMIT_WINDOW_SECONDS },
      registration: {
        max: env.REGISTRATION_RATE_LIMIT_MAX,
        windowSeconds: env.REGISTRATION_RATE_LIMIT_WINDOW_SECONDS,
      },
    },
    requireEmailVerification:
      env.REQUIRE_EMAIL_VERIFICATION !== undefined
        ? env.REQUIRE_EMAIL_VERIFICATION === 'true'
        : env.NODE_ENV === 'production',
    allowLocalRegistration: env.ALLOW_LOCAL_REGISTRATION === 'true',
  };
}

/**
 * Sin CORS_ORIGIN no se habilita CORS: la web llega por rewrites del mismo origen y las apps
 * móviles nativas no están sujetas a CORS. Solo con NODE_ENV=development o test se refleja el origen.
 */
function resolveCorsOrigin(value: string | undefined, nodeEnv: string | undefined): AppConfig['corsOrigin'] {
  if (value) return value.split(',').map((origin) => origin.trim());
  return nodeEnv === 'development' || nodeEnv === 'test';
}

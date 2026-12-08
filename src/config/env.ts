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

/** Versión vigente del texto de aceptación de tratamiento de datos (Ley 1581 de 2012). */
export const DATA_CONSENT_VERSION = '2026-1';

const EmailItemSchema = z.string().email();

function parseCsvList(raw: string | undefined, normalizeLowerCase = false): string[] {
  if (!raw) return [];
  const items = raw
    .split(',')
    .map((item) => (normalizeLowerCase ? item.trim().toLowerCase() : item.trim()))
    .filter((item) => item.length > 0);
  return [...new Set(items)];
}

export interface MicrosoftAuthConfig {
  isConfigured: boolean;
  clientId?: string;
  clientSecret?: string;
  allowedTenants: string[];
  redirectUri?: string;
}

const MIN_SECRET_LENGTH = 16;

function isLocalEnvironment(nodeEnv: string | undefined): boolean {
  return nodeEnv === 'development' || nodeEnv === 'test';
}

function isValidPostgresUrl(value: string): boolean {
  if (!value || value.trim().length === 0) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'postgresql:' || parsed.protocol === 'postgres:') &&
      parsed.hostname.trim().length > 0
    );
  } catch {
    return false;
  }
}

function isValidHttpUrl(value: string, requireHttps: boolean): boolean {
  try {
    const parsed = new URL(value);
    const allowedProtocols = requireHttps ? ['https:'] : ['http:', 'https:'];
    return allowedProtocols.includes(parsed.protocol);
  } catch {
    return false;
  }
}

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).optional(),
    PORT: z.coerce.number().int().positive().max(65535).default(4000),
    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL es obligatoria')
      .refine(isValidPostgresUrl, 'DATABASE_URL debe ser una URL válida de PostgreSQL'),
    JWT_SECRET: z.string({ error: 'JWT_SECRET es obligatorio' }).min(MIN_SECRET_LENGTH),
    QR_HMAC_SECRET: z
      .string()
      .min(MIN_SECRET_LENGTH, 'QR_HMAC_SECRET debe tener al menos 16 caracteres')
      .optional(),
    CORS_ORIGIN: z.string().optional(),
    TRUST_PROXY: z.enum(['true', 'false']).default('false'),
    RESEND_API_KEY: z.string().optional(),
    EMAIL_FROM: z.string().trim().min(1, 'EMAIL_FROM es obligatorio').default('ECI-MyCampus <no-reply@ecimycampus.dev>'),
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
    // Política de verificación de correo y acceso local vs. Microsoft Entra ID.
    REQUIRE_EMAIL_VERIFICATION: z.enum(['true', 'false']).optional(),
    ALLOW_LOCAL_REGISTRATION: z.enum(['true', 'false']).default('true'),
    ALLOW_LOCAL_LOGIN: z.enum(['true', 'false']).default('true'),
    MICROSOFT_CLIENT_ID: z.string().trim().optional(),
    MICROSOFT_CLIENT_SECRET: z.string().trim().optional(),
    MICROSOFT_ALLOWED_TENANTS: z.string().trim().optional(),
    MICROSOFT_REDIRECT_URI: z.string().trim().optional(),
    PUBLIC_WEB_URL: z.string().trim().optional(),
    EVENT_APPROVER_EMAILS: z.string().trim().optional(),
    EVENT_PUBLISHER_EMAILS: z.string().trim().optional(),
    ADMIN_EMAILS: z.string().trim().optional(),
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

    const clientId = env.MICROSOFT_CLIENT_ID || undefined;
    const clientSecret = env.MICROSOFT_CLIENT_SECRET || undefined;
    const allowedTenants = parseCsvList(env.MICROSOFT_ALLOWED_TENANTS);
    const redirectUri = env.MICROSOFT_REDIRECT_URI || undefined;

    const configuredCount = [
      Boolean(clientId),
      Boolean(clientSecret),
      allowedTenants.length > 0,
      Boolean(redirectUri),
    ].filter(Boolean).length;

    if (configuredCount > 0 && configuredCount < 4) {
      const incompleteMessage =
        'Configuración incompleta de Microsoft Entra ID: define MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET, MICROSOFT_ALLOWED_TENANTS y MICROSOFT_REDIRECT_URI, o déjalas todas vacías.';
      if (!clientId) {
        ctx.addIssue({ code: 'custom', path: ['MICROSOFT_CLIENT_ID'], message: incompleteMessage });
      }
      if (!clientSecret) {
        ctx.addIssue({ code: 'custom', path: ['MICROSOFT_CLIENT_SECRET'], message: incompleteMessage });
      }
      if (allowedTenants.length === 0) {
        ctx.addIssue({ code: 'custom', path: ['MICROSOFT_ALLOWED_TENANTS'], message: incompleteMessage });
      }
      if (!redirectUri) {
        ctx.addIssue({ code: 'custom', path: ['MICROSOFT_REDIRECT_URI'], message: incompleteMessage });
      }
    }

    if (redirectUri) {
      if (!isValidHttpUrl(redirectUri, false)) {
        ctx.addIssue({
          code: 'custom',
          path: ['MICROSOFT_REDIRECT_URI'],
          message: 'MICROSOFT_REDIRECT_URI debe ser una URL válida',
        });
      } else if (!isValidHttpUrl(redirectUri, !isLocal)) {
        ctx.addIssue({
          code: 'custom',
          path: ['MICROSOFT_REDIRECT_URI'],
          message: isLocal
            ? 'MICROSOFT_REDIRECT_URI debe usar http o https'
            : 'MICROSOFT_REDIRECT_URI debe usar https fuera de desarrollo o pruebas',
        });
      }
    }

    const publicWebUrl = env.PUBLIC_WEB_URL || undefined;
    if (publicWebUrl) {
      if (!isValidHttpUrl(publicWebUrl, false)) {
        ctx.addIssue({
          code: 'custom',
          path: ['PUBLIC_WEB_URL'],
          message: 'PUBLIC_WEB_URL debe ser una URL válida',
        });
      } else if (!isValidHttpUrl(publicWebUrl, !isLocal)) {
        ctx.addIssue({
          code: 'custom',
          path: ['PUBLIC_WEB_URL'],
          message: isLocal
            ? 'PUBLIC_WEB_URL debe usar http o https'
            : 'PUBLIC_WEB_URL debe usar https fuera de desarrollo o pruebas',
        });
      }
    }

    // Las tres listas de permisos (publicadores, aprobadores y administradores) son correos de la Escuela.
    for (const name of ['EVENT_PUBLISHER_EMAILS', 'EVENT_APPROVER_EMAILS', 'ADMIN_EMAILS'] as const) {
      const invalid = parseCsvList(env[name], true).find((email) => !EmailItemSchema.safeParse(email).success);
      if (invalid) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: `${name} contiene un correo inválido: ${invalid}`,
        });
      }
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
  /** Permite inicio de sesión local por correo y contraseña. */
  allowLocalLogin?: boolean;
  /** Configuración de autenticación institucional con Microsoft Entra ID. */
  microsoft?: MicrosoftAuthConfig;
  /** Lista normalizada en minúsculas de correos institucionales autorizados para aprobar solicitudes de eventos. */
  eventApproverEmails?: string[];
  /** Correos que publican eventos directamente, sin que otra persona los apruebe. */
  eventPublisherEmails?: string[];
  /** Correos con permisos de administración (usuarios, analítica y auditoría). */
  adminEmails?: string[];
  /** Versión vigente del texto de aceptación de tratamiento de datos. */
  dataConsentVersion?: string;
  /** URL pública base del frontend usada en metadatos compartibles sin acoplar dominio fijo. */
  publicWebUrl?: string;
}

function hasNonEmptyText(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Determines whether institutional Microsoft Entra ID authentication is mandatory.
 * Per SRS v3.0 (Section 5 and MC-ACC-RF-01), production authentication is Microsoft-only once
 * local login is disabled (`ALLOW_LOCAL_LOGIN=false`). Before PR-1.3 switches EnvSchema defaults
 * for production, local-only/CI smoke setups remain permitted only in local environments or when
 * `allowLocalLogin === true` is explicitly enabled; otherwise Entra ID is required.
 */
function isMicrosoftAuthMandatory(config: AppConfig, isLocal: boolean): boolean {
  if (config.allowLocalLogin === false) return true;
  return !isLocal && config.allowLocalLogin !== true;
}

function hasMicrosoftAuthIssue(config: AppConfig, isLocal: boolean): boolean {
  const ms = config.microsoft;
  const hasAnyField = Boolean(
    ms &&
      (hasNonEmptyText(ms.clientId) ||
        hasNonEmptyText(ms.clientSecret) ||
        ms.allowedTenants.some((tenant) => hasNonEmptyText(tenant)) ||
        hasNonEmptyText(ms.redirectUri)),
  );
  const hasCompleteValidConfig = Boolean(
    ms?.isConfigured &&
      hasNonEmptyText(ms.clientId) &&
      hasNonEmptyText(ms.clientSecret) &&
      ms.allowedTenants.length > 0 &&
      ms.allowedTenants.every((tenant) => hasNonEmptyText(tenant)) &&
      hasNonEmptyText(ms.redirectUri) &&
      isValidHttpUrl(ms.redirectUri!, !isLocal),
  );

  if (isMicrosoftAuthMandatory(config, isLocal)) {
    return !hasCompleteValidConfig;
  }

  return Boolean((hasAnyField || ms?.isConfigured) && !hasCompleteValidConfig);
}

/**
 * Validates critical runtime settings without throwing raw secret or credential values.
 * Returns the list of configuration keys that failed validation.
 */
export function getCriticalConfigIssues(config: AppConfig): string[] {
  const issues: string[] = [];
  const isLocal = isLocalEnvironment(config.nodeEnv);
  const minPort = config.nodeEnv === 'test' ? 0 : 1;

  if (!Number.isInteger(config.port) || config.port < minPort || config.port > 65535) {
    issues.push('PORT');
  }
  if (!isValidPostgresUrl(config.databaseUrl)) {
    issues.push('DATABASE_URL');
  }
  if (
    typeof config.jwtSecret !== 'string' ||
    config.jwtSecret.length < MIN_SECRET_LENGTH ||
    (!isLocal && config.jwtSecret === EXAMPLE_JWT_SECRET)
  ) {
    issues.push('JWT_SECRET');
  }
  if (!isLocal) {
    if (
      typeof config.qrHmacSecret !== 'string' ||
      config.qrHmacSecret.length < MIN_SECRET_LENGTH ||
      config.qrHmacSecret === EXAMPLE_QR_HMAC_SECRET
    ) {
      issues.push('QR_HMAC_SECRET');
    }
  } else if (config.qrHmacSecret !== undefined && config.qrHmacSecret.length < MIN_SECRET_LENGTH) {
    issues.push('QR_HMAC_SECRET');
  }
  if (typeof config.emailFrom !== 'string' || config.emailFrom.trim().length === 0) {
    issues.push('EMAIL_FROM');
  }

  if (hasMicrosoftAuthIssue(config, isLocal)) {
    issues.push('MICROSOFT_AUTH');
  }
  if (
    config.publicWebUrl !== undefined &&
    (!hasNonEmptyText(config.publicWebUrl) || !isValidHttpUrl(config.publicWebUrl, !isLocal))
  ) {
    issues.push('PUBLIC_WEB_URL');
  }

  return issues;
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
  const clientId = env.MICROSOFT_CLIENT_ID || undefined;
  const clientSecret = env.MICROSOFT_CLIENT_SECRET || undefined;
  const allowedTenants = parseCsvList(env.MICROSOFT_ALLOWED_TENANTS);
  const redirectUri = env.MICROSOFT_REDIRECT_URI || undefined;
  const publicWebUrl = env.PUBLIC_WEB_URL ? env.PUBLIC_WEB_URL.replace(/\/+$/, '') : undefined;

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
    allowLocalLogin: env.ALLOW_LOCAL_LOGIN === 'true',
    microsoft: {
      isConfigured: Boolean(clientId && clientSecret && allowedTenants.length > 0 && redirectUri),
      clientId,
      clientSecret,
      allowedTenants,
      redirectUri,
    },
    eventApproverEmails: parseCsvList(env.EVENT_APPROVER_EMAILS, true),
    eventPublisherEmails: parseCsvList(env.EVENT_PUBLISHER_EMAILS, true),
    adminEmails: parseCsvList(env.ADMIN_EMAILS, true),
    dataConsentVersion: DATA_CONSENT_VERSION,
    publicWebUrl,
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

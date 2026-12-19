import { z } from 'zod';
import {
  DEFAULT_AUTH_RATE_LIMIT,
  DEFAULT_GLOBAL_RATE_LIMIT,
  DEFAULT_REFRESH_RATE_LIMIT,
  DEFAULT_REGISTRATION_RATE_LIMIT,
  type AuthRateLimit,
  type RateLimitPolicies,
} from '../shared/security/auth-rate-limit';

/** Public `.env.example` placeholder: valid for local development only, never allowed in production. */
const EXAMPLE_JWT_SECRET = 'dev_jwt_secret_key_for_eci_mycampus_local_only';
const EXAMPLE_QR_HMAC_SECRET = 'dev_qr_hmac_secret_for_eci_mycampus_local_only';

/** Active version of the Ley 1581 de 2012 data-treatment consent text. */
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

const VALID_AZURE_SSL_MODES = new Set(['require', 'verify-ca', 'verify-full']);

function getAzureSslModeIssue(parsed: URL, varName: 'DATABASE_URL' | 'DIRECT_URL'): string | null {
  if (!parsed.hostname.toLowerCase().endsWith('.postgres.database.azure.com')) {
    return null;
  }
  const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
  if (!sslMode || !VALID_AZURE_SSL_MODES.has(sslMode)) {
    return `${varName} en Azure PostgreSQL debe incluir sslmode=require`;
  }
  return null;
}

function getProductionDatabaseUrlIssue(value: string): string | null {
  if (!isValidPostgresUrl(value)) {
    return 'DATABASE_URL debe ser una URL válida de PostgreSQL';
  }
  const parsed = new URL(value);
  if (parsed.port === '5432') {
    return 'DATABASE_URL en producción no puede usar el puerto directo 5432; debe conectarse mediante PgBouncer en el puerto 6432';
  }
  if (parsed.port !== '6432') {
    return 'DATABASE_URL en producción debe usar el puerto 6432 (PgBouncer)';
  }
  if (parsed.searchParams.get('pgbouncer') !== 'true') {
    return 'DATABASE_URL en producción debe incluir el parámetro pgbouncer=true';
  }
  return getAzureSslModeIssue(parsed, 'DATABASE_URL');
}

function getDirectUrlIssue(value: string): string | null {
  if (!isValidPostgresUrl(value)) {
    return 'DIRECT_URL debe ser una URL válida de PostgreSQL';
  }
  const parsed = new URL(value);
  if (parsed.port === '6432') {
    return 'DIRECT_URL no puede usar el puerto 6432 de PgBouncer; debe apuntar directamente a PostgreSQL en el puerto 5432';
  }
  if (parsed.searchParams.has('pgbouncer')) {
    return 'DIRECT_URL no debe incluir parámetros de PgBouncer y debe conectarse directamente a PostgreSQL en el puerto 5432';
  }
  if (parsed.port !== '5432') {
    return 'DIRECT_URL debe usar explícitamente el puerto 5432 (conexión directa a PostgreSQL)';
  }
  return getAzureSslModeIssue(parsed, 'DIRECT_URL');
}

function isValidCorsOrigin(value: string, requireHttps: boolean): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '*' || trimmed.includes('*')) return false;
  try {
    const parsed = new URL(trimmed);
    const allowedProtocols = requireHttps ? ['https:'] : ['http:', 'https:'];
    return (
      allowedProtocols.includes(parsed.protocol) &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.pathname === '/' &&
      parsed.search === '' &&
      parsed.hash === ''
    );
  } catch {
    return false;
  }
}

function parseCorsOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(',').map((origin) => origin.trim()).filter((origin) => origin.length > 0))];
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
    DIRECT_URL: z.string().trim().optional(),
    JWT_SECRET: z.string({ error: 'JWT_SECRET es obligatorio' }).min(MIN_SECRET_LENGTH),
    QR_HMAC_SECRET: z
      .string()
      .min(MIN_SECRET_LENGTH, 'QR_HMAC_SECRET debe tener al menos 16 caracteres')
      .optional(),
    CORS_ORIGIN: z.string().optional(),
    TRUST_PROXY: z.enum(['true', 'false']).default('false'),
    RESEND_API_KEY: z.string().optional(),
    EMAIL_FROM: z.string().trim().min(1, 'EMAIL_FROM es obligatorio').default('ECI-MyCampus <no-reply@ecimycampus.dev>'),
    // Configurable per-route / per-context rate limits.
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
    // Email verification and local auth vs. Microsoft Entra ID policy.
    REQUIRE_EMAIL_VERIFICATION: z.enum(['true', 'false']).optional(),
    ALLOW_LOCAL_REGISTRATION: z.enum(['true', 'false']).optional(),
    ALLOW_LOCAL_LOGIN: z.enum(['true', 'false']).optional(),
    MICROSOFT_CLIENT_ID: z.string().trim().optional(),
    MICROSOFT_CLIENT_SECRET: z.string().trim().optional(),
    MICROSOFT_ALLOWED_TENANTS: z.string().trim().optional(),
    MICROSOFT_REDIRECT_URI: z.string().trim().optional(),
    EXPECTED_AZURE_FDID: z.string().trim().optional(),
    ORIGIN_VERIFY_SECRET: z.string().trim().optional(),
    PUBLIC_WEB_URL: z.string().trim().optional(),
    CAMPUS_ADDRESS: z.string().trim().max(300, 'CAMPUS_ADDRESS no puede exceder 300 caracteres').optional(),
    BOOTSTRAP_ADMIN_EMAILS: z.string().trim().optional(),
    // In-process Transactional Outbox worker settings (disabled by default in test env).
    OUTBOX_WORKER_ENABLED: z.enum(['true', 'false']).optional(),
    OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(300_000).default(5_000),
    OUTBOX_BUSY_POLL_DELAY_MS: z.coerce.number().int().min(10).max(10_000).default(250),
    OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(20).default(10),
    OUTBOX_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(5).default(4),
    OUTBOX_LEASE_MS: z.coerce.number().int().min(5_000).max(300_000).default(30_000),
    OUTBOX_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(500).max(150_000).optional(),
    OUTBOX_SEND_TIMEOUT_MS: z.coerce.number().int().min(500).max(5_000).default(5_000),
    OUTBOX_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
    // Multimedia blob storage configuration (Local FS or Azure Blob / Azurite).
    STORAGE_PROVIDER: z.enum(['local', 'azure']).optional(),
    LOCAL_STORAGE_DIR: z.string().trim().optional(),
    STORAGE_PUBLIC_BASE_URL: z.string().trim().optional(),
    AZURE_STORAGE_CONNECTION_STRING: z.string().trim().optional(),
    AZURE_STORAGE_ACCOUNT_URL: z.string().trim().optional(),
    AZURE_STORAGE_CONTAINER_POSTERS: z.string().trim().default('posters'),
    AZURE_STORAGE_CONTAINER_AVATARS: z.string().trim().default('avatars'),
    AZURE_STORAGE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(10_000),
    // External Q&A text moderation configuration (D-52 / MC-QA-RF-01, <= 2000 ms + Circuit Breaker).
    TEXT_MODERATION_API_URL: z.string().trim().optional(),
    TEXT_MODERATION_API_KEY: z.string().trim().optional(),
    TEXT_MODERATION_TIMEOUT_MS: z.coerce.number().int().min(100).max(2_000).default(2_000),
    TEXT_MODERATION_CB_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(20).default(3),
    TEXT_MODERATION_CB_RESET_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
    TEXT_MODERATION_CB_HALF_OPEN_SUCCESSES: z.coerce.number().int().min(1).max(10).default(2),
    // Optional Azure Monitor / Application Insights telemetry connection string (PR-6.1 / T6.1).
    APPLICATIONINSIGHTS_CONNECTION_STRING: z.string().trim().optional(),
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

    if (env.NODE_ENV === 'production' && env.ALLOW_LOCAL_LOGIN === 'true') {
      ctx.addIssue({
        code: 'custom',
        path: ['ALLOW_LOCAL_LOGIN'],
        message: 'ALLOW_LOCAL_LOGIN no puede habilitarse en producción',
      });
    }
    if (env.NODE_ENV === 'production' && env.ALLOW_LOCAL_REGISTRATION === 'true') {
      ctx.addIssue({
        code: 'custom',
        path: ['ALLOW_LOCAL_REGISTRATION'],
        message: 'ALLOW_LOCAL_REGISTRATION no puede habilitarse en producción',
      });
    }

    const isProduction = env.NODE_ENV === 'production';
    if (isProduction) {
      const prodDbIssue = getProductionDatabaseUrlIssue(env.DATABASE_URL);
      if (prodDbIssue) {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_URL'],
          message: prodDbIssue,
        });
      }
    }
    const directUrl = env.DIRECT_URL || undefined;
    if (directUrl) {
      const directIssue = getDirectUrlIssue(directUrl);
      if (directIssue) {
        ctx.addIssue({
          code: 'custom',
          path: ['DIRECT_URL'],
          message: directIssue,
        });
      }
    }
    const expectedAzureFdid = env.EXPECTED_AZURE_FDID || undefined;
    const originVerifySecret = env.ORIGIN_VERIFY_SECRET || undefined;

    if (isProduction && !expectedAzureFdid) {
      ctx.addIssue({
        code: 'custom',
        path: ['EXPECTED_AZURE_FDID'],
        message: 'EXPECTED_AZURE_FDID es obligatorio en producción y debe aprovisionarse antes del despliegue',
      });
    }
    if (isProduction && !originVerifySecret) {
      ctx.addIssue({
        code: 'custom',
        path: ['ORIGIN_VERIFY_SECRET'],
        message: 'ORIGIN_VERIFY_SECRET es obligatorio en producción y debe aprovisionarse antes del despliegue',
      });
    } else if (originVerifySecret && originVerifySecret.length < MIN_SECRET_LENGTH) {
      ctx.addIssue({
        code: 'custom',
        path: ['ORIGIN_VERIFY_SECRET'],
        message: `ORIGIN_VERIFY_SECRET debe tener al menos ${MIN_SECRET_LENGTH} caracteres`,
      });
    }

    const corsOrigins = parseCorsOrigins(env.CORS_ORIGIN);
    for (const origin of corsOrigins) {
      if (origin === '*' || origin.includes('*')) {
        ctx.addIssue({
          code: 'custom',
          path: ['CORS_ORIGIN'],
          message: "CORS_ORIGIN no permite comodín '*'",
        });
        break;
      }
      if (!isValidCorsOrigin(origin, !isLocal)) {
        ctx.addIssue({
          code: 'custom',
          path: ['CORS_ORIGIN'],
          message: isLocal
            ? 'CORS_ORIGIN debe contener orígenes válidos http:// o https:// sin ruta ni credenciales'
            : 'CORS_ORIGIN debe contener orígenes válidos https:// sin ruta ni comodines fuera de desarrollo o pruebas',
        });
        break;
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

    // Initial bootstrap administrator emails are validated and normalized cleanly (used only when 0 active admins exist).
    const invalidBootstrap = parseCsvList(env.BOOTSTRAP_ADMIN_EMAILS, true).find(
      (email) => !EmailItemSchema.safeParse(email).success,
    );
    if (invalidBootstrap) {
      ctx.addIssue({
        code: 'custom',
        path: ['BOOTSTRAP_ADMIN_EMAILS'],
        message: `BOOTSTRAP_ADMIN_EMAILS contiene un correo inválido: ${invalidBootstrap}`,
      });
    }

    const heartbeatIntervalMs = env.OUTBOX_HEARTBEAT_INTERVAL_MS ?? Math.floor(env.OUTBOX_LEASE_MS / 3);
    if (heartbeatIntervalMs >= env.OUTBOX_LEASE_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['OUTBOX_HEARTBEAT_INTERVAL_MS'],
        message: 'OUTBOX_HEARTBEAT_INTERVAL_MS must be strictly less than OUTBOX_LEASE_MS',
      });
    }

    const storagePublicBaseUrl = env.STORAGE_PUBLIC_BASE_URL || undefined;
    if (storagePublicBaseUrl && !isValidHttpUrl(storagePublicBaseUrl, !isLocal)) {
      ctx.addIssue({
        code: 'custom',
        path: ['STORAGE_PUBLIC_BASE_URL'],
        message: isLocal
          ? 'STORAGE_PUBLIC_BASE_URL debe ser una URL http:// o https:// válida'
          : 'STORAGE_PUBLIC_BASE_URL debe usar https:// fuera de desarrollo o pruebas',
      });
    }

    const azureConnStr = env.AZURE_STORAGE_CONNECTION_STRING || undefined;
    const azureAccountUrl = env.AZURE_STORAGE_ACCOUNT_URL || undefined;
    if (azureAccountUrl && !isValidHttpUrl(azureAccountUrl, !isLocal)) {
      ctx.addIssue({
        code: 'custom',
        path: ['AZURE_STORAGE_ACCOUNT_URL'],
        message: isLocal
          ? 'AZURE_STORAGE_ACCOUNT_URL debe ser una URL http:// o https:// válida'
          : 'AZURE_STORAGE_ACCOUNT_URL debe usar https:// fuera de desarrollo o pruebas',
      });
    }

    const containerNameRe = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/;
    if (!containerNameRe.test(env.AZURE_STORAGE_CONTAINER_POSTERS.toLowerCase())) {
      ctx.addIssue({
        code: 'custom',
        path: ['AZURE_STORAGE_CONTAINER_POSTERS'],
        message: 'AZURE_STORAGE_CONTAINER_POSTERS debe cumplir reglas de nombre de contenedor Azure (3-63 minúsculas/guiones)',
      });
    }
    if (!containerNameRe.test(env.AZURE_STORAGE_CONTAINER_AVATARS.toLowerCase())) {
      ctx.addIssue({
        code: 'custom',
        path: ['AZURE_STORAGE_CONTAINER_AVATARS'],
        message: 'AZURE_STORAGE_CONTAINER_AVATARS debe cumplir reglas de nombre de contenedor Azure (3-63 minúsculas/guiones)',
      });
    }

    const resolvedStorageProvider =
      env.STORAGE_PROVIDER ?? (azureConnStr || azureAccountUrl ? 'azure' : 'local');
    if (resolvedStorageProvider === 'azure' && !azureConnStr && !azureAccountUrl) {
      ctx.addIssue({
        code: 'custom',
        path: ['STORAGE_PROVIDER'],
        message: 'STORAGE_PROVIDER=azure requiere AZURE_STORAGE_CONNECTION_STRING o AZURE_STORAGE_ACCOUNT_URL',
      });
    }

    const moderationApiUrl = env.TEXT_MODERATION_API_URL || undefined;
    if (moderationApiUrl && !isValidHttpUrl(moderationApiUrl, !isLocal)) {
      ctx.addIssue({
        code: 'custom',
        path: ['TEXT_MODERATION_API_URL'],
        message: isLocal
          ? 'TEXT_MODERATION_API_URL debe ser una URL http:// o https:// válida'
          : 'TEXT_MODERATION_API_URL debe usar https:// fuera de desarrollo o pruebas',
      });
    }
  });

export interface TextModerationConfig {
  apiUrl?: string;
  apiKey?: string;
  timeoutMs: number;
  circuitBreakerFailureThreshold: number;
  circuitBreakerResetTimeoutMs: number;
  circuitBreakerHalfOpenSuccesses: number;
}

export interface StorageConfig {
  provider: 'local' | 'azure';
  localDir: string;
  publicBaseUrl?: string;
  azureConnectionString?: string;
  azureAccountUrl?: string;
  postersContainer: string;
  avatarsContainer: string;
  timeoutMs: number;
}

export interface OutboxWorkerConfig {
  enabled: boolean;
  pollIntervalMs: number;
  busyPollDelayMs: number;
  batchSize: number;
  concurrency: number;
  leaseDurationMs: number;
  heartbeatIntervalMs: number;
  sendTimeoutMs: number;
  shutdownDrainTimeoutMs: number;
}

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  qrHmacSecret?: string;
  corsOrigin: string[] | boolean;
  /** Enable only behind a trusted proxy that controls X-Forwarded-For, such as Azure ingress. */
  trustProxy?: boolean;
  resendApiKey?: string;
  emailFrom: string;
  /** Strict authentication rate limit (backward-compatible option). */
  authRateLimit?: AuthRateLimit;
  /** Granular rate-limit policies (global, auth, refresh, and registrations). */
  rateLimits?: RateLimitPolicies;
  /** Requires verified email before allowing local password login. */
  requireEmailVerification?: boolean;
  /** Enables local password registration (can be disabled when only Microsoft Entra ID is used). */
  allowLocalRegistration?: boolean;
  /** Enables local email/password login. */
  allowLocalLogin?: boolean;
  /** Institutional Microsoft Entra ID OIDC configuration. */
  microsoft?: MicrosoftAuthConfig;
  /** Lowercase normalized initial admin emails eligible strictly when 0 active ADMINISTRADOR users exist. */
  bootstrapAdminEmails?: string[];
  /** Active version of the data-treatment consent text. */
  dataConsentVersion?: string;
  /** Public frontend base URL used in shareable metadata without coupling to a fixed domain. */
  publicWebUrl?: string;
  /** Optional physical campus street address included in generated `.ics` calendar exports when configured. */
  campusAddress?: string;
  /** Azure Front Door ID (`X-Azure-FDID`) enforced on `/api/v1/*` when configured. */
  expectedAzureFdid?: string;
  /** Shared origin verification secret (`X-Origin-Verify`) sent by BFF/Front Door. */
  originVerifySecret?: string;
  /** Configuration for the in-process Fastify Transactional Outbox worker. */
  outboxWorker?: OutboxWorkerConfig;
  /** Multimedia blob storage configuration (local FS vs Azure Blob / Azurite). */
  storage?: StorageConfig;
  /** External Q&A text moderation and circuit breaker configuration (D-52). */
  textModeration?: TextModerationConfig;
  /** Optional Azure Monitor / Application Insights telemetry connection string (PR-6.1 / T6.1). */
  applicationInsightsConnectionString?: string;
}

function hasNonEmptyText(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Determines whether institutional Microsoft Entra ID authentication is mandatory.
 * Per SRS v3.0 (Section 5 and MC-ACC-RF-01), production authentication is strictly
 * Microsoft-only (`ALLOW_LOCAL_*` disabled), and local environments require Entra ID
 * whenever `allowLocalLogin` is turned off.
 */
function isMicrosoftAuthMandatory(config: AppConfig, isLocal: boolean): boolean {
  return !isLocal || config.allowLocalLogin === false;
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
  } else if (config.nodeEnv === 'production' && getProductionDatabaseUrlIssue(config.databaseUrl) !== null) {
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

  if (!isLocal && config.allowLocalLogin === true) {
    issues.push('ALLOW_LOCAL_LOGIN');
  }
  if (!isLocal && config.allowLocalRegistration === true) {
    issues.push('ALLOW_LOCAL_REGISTRATION');
  }
  const invalidOriginVerifySecret =
    typeof config.originVerifySecret !== 'string' || config.originVerifySecret.trim().length < MIN_SECRET_LENGTH;

  if (!isLocal) {
    if (!hasNonEmptyText(config.expectedAzureFdid)) {
      issues.push('EXPECTED_AZURE_FDID');
    }
    if (invalidOriginVerifySecret) {
      issues.push('ORIGIN_VERIFY_SECRET');
    }
  } else {
    if (config.expectedAzureFdid !== undefined && !hasNonEmptyText(config.expectedAzureFdid)) {
      issues.push('EXPECTED_AZURE_FDID');
    }
    if (config.originVerifySecret !== undefined && invalidOriginVerifySecret) {
      issues.push('ORIGIN_VERIFY_SECRET');
    }
  }
  if (!isLocal && config.corsOrigin === true) {
    issues.push('CORS_ORIGIN');
  } else if (Array.isArray(config.corsOrigin) && config.corsOrigin.some((origin) => !isValidCorsOrigin(origin, !isLocal))) {
    issues.push('CORS_ORIGIN');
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
  if (config.storage?.provider === 'azure') {
    const hasConnStr = hasNonEmptyText(config.storage.azureConnectionString);
    const hasAccountUrl = hasNonEmptyText(config.storage.azureAccountUrl);
    if (!hasConnStr && !hasAccountUrl) {
      issues.push('STORAGE_PROVIDER');
    }
    if (hasAccountUrl && !isValidHttpUrl(config.storage.azureAccountUrl!, !isLocal)) {
      issues.push('AZURE_STORAGE_ACCOUNT_URL');
    }
  }
  if (
    config.storage?.publicBaseUrl !== undefined &&
    (!hasNonEmptyText(config.storage.publicBaseUrl) || !isValidHttpUrl(config.storage.publicBaseUrl, !isLocal))
  ) {
    issues.push('STORAGE_PUBLIC_BASE_URL');
  }
  if (
    config.textModeration?.apiUrl !== undefined &&
    (!hasNonEmptyText(config.textModeration.apiUrl) || !isValidHttpUrl(config.textModeration.apiUrl, !isLocal))
  ) {
    issues.push('TEXT_MODERATION_API_URL');
  }

  return issues;
}

/** Single process.env reader: validates on startup (fail-fast) and returns typed configuration. */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`[config] Invalid environment variables -> ${issues}`);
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
    allowLocalRegistration:
      env.NODE_ENV === 'production'
        ? false
        : env.ALLOW_LOCAL_REGISTRATION !== undefined
          ? env.ALLOW_LOCAL_REGISTRATION === 'true'
          : true,
    allowLocalLogin:
      env.NODE_ENV === 'production'
        ? false
        : env.ALLOW_LOCAL_LOGIN !== undefined
          ? env.ALLOW_LOCAL_LOGIN === 'true'
          : true,
    microsoft: {
      isConfigured: Boolean(clientId && clientSecret && allowedTenants.length > 0 && redirectUri),
      clientId,
      clientSecret,
      allowedTenants,
      redirectUri,
    },
    bootstrapAdminEmails: parseCsvList(env.BOOTSTRAP_ADMIN_EMAILS, true),
    dataConsentVersion: DATA_CONSENT_VERSION,
    publicWebUrl,
    campusAddress: env.CAMPUS_ADDRESS || undefined,
    expectedAzureFdid: env.EXPECTED_AZURE_FDID || undefined,
    originVerifySecret: env.ORIGIN_VERIFY_SECRET || undefined,
    outboxWorker: {
      enabled: env.OUTBOX_WORKER_ENABLED !== undefined ? env.OUTBOX_WORKER_ENABLED === 'true' : nodeEnv !== 'test',
      pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
      busyPollDelayMs: env.OUTBOX_BUSY_POLL_DELAY_MS,
      batchSize: env.OUTBOX_BATCH_SIZE,
      concurrency: env.OUTBOX_WORKER_CONCURRENCY,
      leaseDurationMs: env.OUTBOX_LEASE_MS,
      heartbeatIntervalMs: env.OUTBOX_HEARTBEAT_INTERVAL_MS ?? Math.floor(env.OUTBOX_LEASE_MS / 3),
      sendTimeoutMs: env.OUTBOX_SEND_TIMEOUT_MS,
      shutdownDrainTimeoutMs: env.OUTBOX_SHUTDOWN_TIMEOUT_MS,
    },
    storage: {
      provider:
        env.STORAGE_PROVIDER ??
        (env.AZURE_STORAGE_CONNECTION_STRING || env.AZURE_STORAGE_ACCOUNT_URL ? 'azure' : 'local'),
      localDir: env.LOCAL_STORAGE_DIR || './storage/media',
      publicBaseUrl: env.STORAGE_PUBLIC_BASE_URL ? env.STORAGE_PUBLIC_BASE_URL.replace(/\/+$/, '') : undefined,
      azureConnectionString: env.AZURE_STORAGE_CONNECTION_STRING || undefined,
      azureAccountUrl: env.AZURE_STORAGE_ACCOUNT_URL ? env.AZURE_STORAGE_ACCOUNT_URL.replace(/\/+$/, '') : undefined,
      postersContainer: env.AZURE_STORAGE_CONTAINER_POSTERS.toLowerCase(),
      avatarsContainer: env.AZURE_STORAGE_CONTAINER_AVATARS.toLowerCase(),
      timeoutMs: env.AZURE_STORAGE_TIMEOUT_MS,
    },
    textModeration: {
      apiUrl: env.TEXT_MODERATION_API_URL || undefined,
      apiKey: env.TEXT_MODERATION_API_KEY || undefined,
      timeoutMs: env.TEXT_MODERATION_TIMEOUT_MS,
      circuitBreakerFailureThreshold: env.TEXT_MODERATION_CB_FAILURE_THRESHOLD,
      circuitBreakerResetTimeoutMs: env.TEXT_MODERATION_CB_RESET_TIMEOUT_MS,
      circuitBreakerHalfOpenSuccesses: env.TEXT_MODERATION_CB_HALF_OPEN_SUCCESSES,
    },
    applicationInsightsConnectionString: env.APPLICATIONINSIGHTS_CONNECTION_STRING || undefined,
  };
}

/**
 * Without CORS_ORIGIN, CORS stays disabled outside local development/test (same-origin BFF proxy
 * and native mobile clients do not need cross-origin headers).
 */
function resolveCorsOrigin(value: string | undefined, nodeEnv: string | undefined): AppConfig['corsOrigin'] {
  const origins = parseCorsOrigins(value);
  if (origins.length > 0) {
    return [...new Set(origins.map((origin) => new URL(origin).origin))];
  }
  return nodeEnv === 'development' || nodeEnv === 'test';
}

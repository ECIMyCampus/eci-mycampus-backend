import { randomUUID } from 'node:crypto';
import { trace } from '@opentelemetry/api';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { getCriticalConfigIssues, type AppConfig } from './config/env';
import { MAX_POSTER_IMAGE_BYTES } from './shared/application/blob-storage';
import { TooManyRequestsException } from './shared/errors/app.exception';
import { registerErrorHandler, registerNotFoundHandler } from './shared/errors/error-handler';
import { buildErrorResponse } from './shared/errors/error.response.dto';
import type { AppModule } from './shared/http/app-module';
import {
  authRateLimitPlugin,
  DEFAULT_ADMIN_RATE_LIMIT,
  DEFAULT_AUTH_RATE_LIMIT,
  DEFAULT_GLOBAL_RATE_LIMIT,
  DEFAULT_PRE_AUTH_RATE_LIMIT,
  DEFAULT_REFRESH_RATE_LIMIT,
  DEFAULT_REGISTRATION_RATE_LIMIT,
  DEFAULT_SELF_DATA_EXPORT_RATE_LIMIT,
  DEFAULT_SENSITIVE_WRITE_RATE_LIMIT,
  type RateLimitPolicies,
} from './shared/security/auth-rate-limit';
import { createAuthenticationPlugin } from './shared/security/auth.guard';
import type { ActorSessionVerifier } from './shared/security/identity';
import { openApiSecurityPlugin } from './shared/security/openapi-security';
import { originProtectionPlugin } from './shared/security/origin-protection';
import { buildPinoLoggerOptions, type AppLogger } from './shared/utils/logger';
import {
  enterCorrelationContext,
  formatTraceparent,
  getCurrentTraceparent,
  resolveTraceparent,
} from './shared/utils/request-context';

export const READINESS_TIMEOUT_MS = 3_000;

export interface ReadinessCheckOptions {
  timeoutMs: number;
  signal: AbortSignal;
}

class ReadinessTimeoutError extends Error {
  constructor() {
    super('Readiness probe timed out');
    this.name = 'ReadinessTimeoutError';
  }
}

async function runReadinessCheck(
  checkReadiness: (options?: ReadinessCheckOptions) => Promise<void>,
  timeoutMs: number,
): Promise<void> {
  const controller = new AbortController();
  let settled = false;

  return await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const timeoutError = new ReadinessTimeoutError();
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);

    let probePromise: Promise<void>;
    try {
      probePromise = Promise.resolve(checkReadiness({ timeoutMs, signal: controller.signal }));
    } catch (err) {
      settled = true;
      clearTimeout(timer);
      reject(err);
      return;
    }

    probePromise.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export interface BackgroundWorkerLifecycle {
  start(): Promise<void> | void;
  stop(): Promise<void>;
}

export interface AppContainer {
  modules: AppModule[];
  /** Authoritative active-state and `tokenVersion` check for incoming Bearer JWTs (CI-08). */
  verifyActorSession?: ActorSessionVerifier;
  /** Verifies external dependencies; throws if the application cannot serve traffic. */
  checkReadiness?(options?: ReadinessCheckOptions): Promise<void>;
  /** Optional in-process background worker bound strictly to Fastify onReady/onClose hooks. */
  backgroundWorker?: BackgroundWorkerLifecycle;
  dispose(): Promise<void>;
}

export type ContainerFactory = (logger: AppLogger) => AppContainer;

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** Reuses a safe caller-supplied `X-Request-Id` or generates a fresh UUIDv4 per request. */
export function resolveRequestId(rawHeader: string | string[] | undefined): string {
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (SAFE_REQUEST_ID_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return randomUUID();
}

export interface BuildAppOptions {
  /** Optional custom Pino output stream (used by automated PII redaction tests to capture stdout JSON). */
  loggerStream?: NodeJS.WritableStream;
  /** Explicit log level override (defaults to `info` in production, `debug` otherwise). */
  loggerLevel?: string;
}

function getActiveSpanTraceparent(): string | null {
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (!spanContext) {
    return null;
  }
  return formatTraceparent(spanContext.traceId, spanContext.spanId, spanContext.traceFlags);
}

/**
 * Builds the Fastify application without binding a TCP port. Accepts a container factory
 * so web/contract tests can inject modules backed by in-memory repositories.
 */
export async function buildApp(
  config: AppConfig,
  containerFactory: ContainerFactory,
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const loggerConfig =
    config.nodeEnv === 'test' && !options.loggerStream && !options.loggerLevel
      ? false
      : buildPinoLoggerOptions({
          level: options.loggerLevel ?? (config.nodeEnv === 'production' ? 'info' : 'debug'),
          stream: options.loggerStream,
        });

  const app = Fastify({
    logger: loggerConfig,
    trustProxy: config.trustProxy ?? false,
    genReqId: (req) => resolveRequestId(req.headers['x-request-id']),
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('onRequest', async (request) => {
    const requestId = String(request.id);
    const traceparent = resolveTraceparent(request.headers.traceparent, getActiveSpanTraceparent());
    const rawTracestate = request.headers.tracestate;
    const tracestate =
      typeof rawTracestate === 'string'
        ? rawTracestate
        : Array.isArray(rawTracestate)
          ? rawTracestate[0]
          : undefined;
    enterCorrelationContext({ requestId, traceparent, tracestate });
  });
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Request-Id', String(request.id));
    const traceparent = getCurrentTraceparent();
    if (traceparent) {
      reply.header('traceparent', traceparent);
    }
    return payload;
  });
  registerErrorHandler(app);
  registerNotFoundHandler(app);

  const container = containerFactory(app.log);
  app.addHook('onReady', async () => {
    await container.backgroundWorker?.start();
  });
  app.addHook('onClose', async () => {
    await container.backgroundWorker?.stop();
    await container.dispose();
  });

  const isProduction = config.nodeEnv === 'production';

  await app.register(
    originProtectionPlugin({
      isProduction,
      expectedAzureFdid: config.expectedAzureFdid,
      originVerifySecret: config.originVerifySecret,
    }),
  );

  await app.register(helmet, {
    contentSecurityPolicy: isProduction
      ? {
          directives: {
            defaultSrc: ["'none'"],
            frameAncestors: ["'none'"],
          },
        }
      : false,
    crossOriginResourcePolicy: { policy: isProduction ? 'same-origin' : 'cross-origin' },
    frameguard: isProduction ? { action: 'deny' } : { action: 'sameorigin' },
    referrerPolicy: { policy: 'no-referrer' },
    hsts: isProduction ? { maxAge: 31_536_000, includeSubDomains: true } : false,
  });
  await app.register(cookie, {
    secret: config.jwtSecret,
    hook: 'onRequest',
  });
  await app.register(cors, {
    origin: config.corsOrigin,
    credentials: true,
    // @fastify/cors 11 narrowed default methods to GET, HEAD, and POST; the API also uses PATCH.
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE'],
    exposedHeaders: ['X-Request-Id', 'ETag', 'Deprecation', 'traceparent'],
  });
  await app.register(multipart, {
    attachFieldsToBody: false,
    limits: {
      fileSize: MAX_POSTER_IMAGE_BYTES,
      files: 2,
      fields: 10,
      parts: 12,
      headerPairs: 100,
    },
  });
  await app.register(jwt, { secret: config.jwtSecret });

  const testUnlimited = { max: 10000, windowSeconds: 60 };
  const isTestDefault = config.nodeEnv === 'test' && !config.rateLimits && !config.authRateLimit;
  const globalPolicy = config.rateLimits?.global ?? (isTestDefault ? testUnlimited : DEFAULT_GLOBAL_RATE_LIMIT);
  const policies: Required<RateLimitPolicies> = {
    global: globalPolicy,
    auth: config.rateLimits?.auth ?? config.authRateLimit ?? (isTestDefault ? testUnlimited : DEFAULT_AUTH_RATE_LIMIT),
    refresh: config.rateLimits?.refresh ?? (isTestDefault ? testUnlimited : DEFAULT_REFRESH_RATE_LIMIT),
    registration:
      config.rateLimits?.registration ?? (isTestDefault ? testUnlimited : DEFAULT_REGISTRATION_RATE_LIMIT),
    admin: config.rateLimits?.admin ?? (isTestDefault ? testUnlimited : DEFAULT_ADMIN_RATE_LIMIT),
    selfDataExport:
      config.rateLimits?.selfDataExport ?? (isTestDefault ? testUnlimited : DEFAULT_SELF_DATA_EXPORT_RATE_LIMIT),
    sensitiveWrite:
      config.rateLimits?.sensitiveWrite ?? (isTestDefault ? testUnlimited : DEFAULT_SENSITIVE_WRITE_RATE_LIMIT),
    preAuth:
      config.rateLimits?.preAuth ??
      (isTestDefault
        ? testUnlimited
        : {
            max: Math.max(globalPolicy.max * 5, DEFAULT_PRE_AUTH_RATE_LIMIT.max),
            windowSeconds: globalPolicy.windowSeconds,
          }),
  };

  // Register per-route strict limits BEFORE the global plugin, which reads route config at registration time.
  await app.register(authRateLimitPlugin(policies));
  await app.register(rateLimit, {
    hook: 'preValidation',
    max: policies.global.max,
    timeWindow: policies.global.windowSeconds * 1000,
    keyGenerator: (request) => (request.actor ? `user:${request.actor.id}` : `ip:${request.ip}`),
    allowList: (request) => {
      const path = request.url.split('?')[0];
      return (
        (request.method === 'GET' || request.method === 'HEAD') &&
        (path === '/health' || path === '/health/ready') &&
        request.headers.authorization === undefined
      );
    },
    // 429 responses use the standard API error envelope (the plugin adds Retry-After automatically).
    errorResponseBuilder: (_request, context) =>
      new TooManyRequestsException(
        `Demasiados intentos. Vuelve a intentarlo en ${Math.max(1, Math.ceil(context.ttl / 1000))} segundos.`,
      ),
  });
  app.addHook('onSend', async (request, reply, payload) => {
    const path = request.url.split('?')[0];
    if (path.startsWith('/api/v1/') && reply.getHeader('cache-control') === undefined) {
      reply.header('Cache-Control', 'private, no-store');
    }
    return payload;
  });
  // Protect `jwtVerify()` and `verifyActorSession()` in `onRequest` against forged/repeated Bearer floods
  // without touching `req[rateLimitRan]`, so per-user `preValidation` quotas still execute independently.
  const checkPreAuthRateLimit = app.createRateLimit({
    max: policies.preAuth.max,
    timeWindow: policies.preAuth.windowSeconds * 1000,
    keyGenerator: (request) => `preauth:${request.ip}`,
    allowList: (request) => {
      const path = request.url.split('?')[0];
      return (
        (request.method === 'GET' || request.method === 'HEAD') &&
        (path === '/health' || path === '/health/ready') &&
        request.headers.authorization === undefined
      );
    },
  });
  // Register before swagger and routes so `request.actor` is populated for `preValidation` rate limiting.
  await app.register(
    createAuthenticationPlugin({
      verifyActorSession: container.verifyActorSession,
      preAuthRateLimit: async (request, reply) => {
        const result = await checkPreAuthRateLimit(request);
        if (!result.isAllowed && result.isExceeded) {
          const retryAfterSeconds = Math.max(1, Math.ceil(result.ttl / 1000));
          reply.header('retry-after', String(retryAfterSeconds));
          throw new TooManyRequestsException(
            `Demasiados intentos. Vuelve a intentarlo en ${retryAfterSeconds} segundos.`,
          );
        }
      },
    }),
  );
  // Register before swagger and routes so Bearer security metadata mirrors route guards.
  await app.register(openApiSecurityPlugin);

  if (config.nodeEnv !== 'production') {
    await app.register(swagger, {
      openapi: {
        info: { title: 'ECI-MyCampus API', version: '1.0.0' },
        components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      },
      transform: jsonSchemaTransform,
    });
    await app.register(swaggerUi, { routePrefix: '/docs' });
  }

  app.get('/health', { schema: { hide: true } }, async () => ({
    status: 'ok',
    service: 'eci-mycampus-backend',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    memory: {
      rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      heapUsedMb: Math.round(process.memoryUsage().heapUsed / (1024 * 1024)),
    },
  }));

  app.get('/health/ready', { schema: { hide: true } }, async (request, reply) => {
    const configIssues = getCriticalConfigIssues(config);
    if (configIssues.length > 0) {
      request.log.error(
        { reason: 'invalid_critical_config', keys: configIssues },
        'Readiness check failed: critical configuration missing or invalid',
      );
      return reply
        .status(503)
        .send(buildErrorResponse(503, 'Service Unavailable', 'El servicio aún no está disponible.', request.url));
    }

    const checkReadiness = container.checkReadiness;
    if (!checkReadiness) {
      request.log.error(
        { reason: 'missing_readiness_probe' },
        'Readiness check failed: database readiness probe is not configured',
      );
      return reply
        .status(503)
        .send(buildErrorResponse(503, 'Service Unavailable', 'El servicio aún no está disponible.', request.url));
    }

    try {
      await runReadinessCheck(checkReadiness, READINESS_TIMEOUT_MS);
      return { status: 'ready' };
    } catch (err) {
      request.log.error(
        {
          reason: err instanceof ReadinessTimeoutError ? 'database_timeout' : 'database_unavailable',
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'Readiness check failed: database probe error',
      );
      return reply
        .status(503)
        .send(buildErrorResponse(503, 'Service Unavailable', 'El servicio aún no está disponible.', request.url));
    }
  });

  for (const module of container.modules) {
    await app.register(
      async (scope) => {
        registerErrorHandler(scope, module.errorMessages);
        await scope.register(module.routes);
      },
      { prefix: module.prefix },
    );
  }

  return app;
}

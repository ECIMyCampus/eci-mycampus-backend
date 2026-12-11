import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, READINESS_TIMEOUT_MS, type AppContainer, type ReadinessCheckOptions } from '../../src/app';
import { loadConfig, type AppConfig } from '../../src/config/env';
import { checkDatabaseReadiness } from '../../src/shared/database/prisma';
import { constantTimeStringEqual } from '../../src/shared/security/origin-protection';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: false,
  emailFrom: 'test@ecimycampus.dev',
};

const FORWARDED = { 'x-forwarded-for': '203.0.113.7' };

describe('Soporte de despliegue detrás de un proxy (Azure)', () => {
  let app: FastifyInstance;

  const start = async (overrides: Partial<AppConfig> = {}, container: Partial<AppContainer> = {}) => {
    app = await buildApp({ ...config, ...overrides }, () => ({
      modules: [
        {
          prefix: '/probe',
          routes: async (fastify) => {
            fastify.get('/ip', async (request) => ({ ip: request.ip }));
          },
          errorMessages: {
            validation: 'v',
            serialization: 's',
            uniqueConflict: 'u',
            recordNotFound: 'r',
          },
        },
      ],
      dispose: async () => {},
      ...container,
    }));
  };

  afterEach(async () => {
    await app.close();
  });

  it('GET /health/ready responde 200 si las dependencias están disponibles', async () => {
    await start({}, { checkReadiness: async () => {} });

    const res = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready' });
  });

  it('GET /health/ready responde 503 sin filtrar el error interno', async () => {
    await start({}, {
      checkReadiness: async () => {
        throw new Error('password authentication failed for user admin');
      },
    });

    const res = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: 503, error: 'Service Unavailable' });
    expect(res.body).not.toContain('password');
  });

  it('GET /health sigue respondiendo aunque la base de datos no esté lista', async () => {
    await start({}, {
      checkReadiness: async () => {
        throw new Error('sin conexión');
      },
    });

    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  it('GET /health/ready returns 200 in production mode when critical config, Entra ID, and DB probe succeed', async () => {
    await start(
      {
        nodeEnv: 'production',
        port: 4000,
        databaseUrl: 'postgresql://ecimycampus_app:dbsecret@pgbouncer-host:6432/ecimycampus?pgbouncer=true',
        jwtSecret: 'prod_jwt_secret_longer_than_sixteen',
        qrHmacSecret: 'prod_qr_secret_longer_than_sixteen',
        expectedAzureFdid: 'afd-eci-prod-001',
        originVerifySecret: 'bff_origin_verify_secret_987654',
        allowLocalLogin: false,
        microsoft: {
          isConfigured: true,
          clientId: 'prod-client-id',
          clientSecret: 'prod-client-secret',
          allowedTenants: ['prod-tenant-id'],
          redirectUri: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
        },
      },
      { checkReadiness: async () => {} },
    );

    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready' });
  });

  it('GET /health/ready returns 503 in production mode when institutional auth is mandatory and Microsoft config is absent', async () => {
    const dbCheck = vi.fn(async () => {});
    await start(
      {
        nodeEnv: 'production',
        port: 4000,
        databaseUrl: 'postgresql://ecimycampus_app:dbsecret@pgbouncer-host:6432/ecimycampus?pgbouncer=true',
        jwtSecret: 'prod_jwt_secret_longer_than_sixteen',
        qrHmacSecret: 'prod_qr_secret_longer_than_sixteen',
        expectedAzureFdid: 'afd-eci-prod-001',
        originVerifySecret: 'bff_origin_verify_secret_987654',
        allowLocalLogin: false,
        microsoft: undefined,
      },
      { checkReadiness: dbCheck },
    );

    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(dbCheck).not.toHaveBeenCalled();
    expect(res.body).not.toContain('MICROSOFT');
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  it('GET /health/ready returns 503 in production mode when DATABASE_URL targets direct port 5432 instead of PgBouncer 6432', async () => {
    const dbCheck = vi.fn(async () => {});
    await start(
      {
        nodeEnv: 'production',
        port: 4000,
        databaseUrl: 'postgresql://ecimycampus_app:dbsecret_leaked@postgres-host:5432/ecimycampus?pgbouncer=true',
        jwtSecret: 'prod_jwt_secret_longer_than_sixteen',
        qrHmacSecret: 'prod_qr_secret_longer_than_sixteen',
        expectedAzureFdid: 'afd-eci-prod-001',
        originVerifySecret: 'bff_origin_verify_secret_987654',
        allowLocalLogin: false,
        microsoft: {
          isConfigured: true,
          clientId: 'prod-client-id',
          clientSecret: 'prod-client-secret',
          allowedTenants: ['prod-tenant-id'],
          redirectUri: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
        },
      },
      { checkReadiness: dbCheck },
    );

    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(dbCheck).not.toHaveBeenCalled();
    expect(res.body).not.toContain('dbsecret_leaked');
    expect(res.body).not.toContain('DATABASE_URL');
  });

  it('GET /health/ready returns 503 when database check is not configured', async () => {
    await start({}, {});

    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: 503, error: 'Service Unavailable' });
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  it('GET /health/ready returns 503 without leaking connection URLs, credentials or tokens on DB failure', async () => {
    await start({}, {
      checkReadiness: async () => {
        throw new Error(
          'connect failed for postgresql://ecimycampus_app:TopSecretPass@pg-prod:6432/db?token=abc123xyz',
        );
      },
    });

    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      status: 503,
      error: 'Service Unavailable',
      mensaje: 'El servicio aún no está disponible.',
      path: '/health/ready',
    });
    expect(res.body).not.toContain('TopSecretPass');
    expect(res.body).not.toContain('pg-prod');
    expect(res.body).not.toContain('abc123xyz');
    expect(res.body).not.toContain('postgresql://');
  });

  it('GET /health/ready aborts signal on timeout and leaves no pending timers or unhandled rejections', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      let capturedOptions: ReadinessCheckOptions | undefined;
      let abortedCallbackInvoked = false;
      let innerTimerCleared = false;

      await start({}, {
        checkReadiness: (options) => {
          capturedOptions = options;
          return new Promise<void>((_, reject) => {
            const innerTimer = setTimeout(() => reject(new Error('never-triggered')), 30_000);
            options?.signal.addEventListener(
              'abort',
              () => {
                abortedCallbackInvoked = true;
                clearTimeout(innerTimer);
                innerTimerCleared = true;
                reject(options.signal.reason ?? new Error('aborted'));
              },
              { once: true },
            );
          });
        },
      });

      const responsePromise = app.inject({ method: 'GET', url: '/health/ready' });
      await vi.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS + 100);
      const res = await responsePromise;
      await Promise.resolve();

      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ status: 503, error: 'Service Unavailable' });
      expect(capturedOptions?.timeoutMs).toBe(READINESS_TIMEOUT_MS);
      expect(capturedOptions?.signal.aborted).toBe(true);
      expect(abortedCallbackInvoked).toBe(true);
      expect(innerTimerCleared).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(unhandledRejections).toEqual([]);
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });

  it('GET /health/ready clears timeout timer cleanly on fast success and swallows late underlying rejections', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      let triggerLateReject: ((reason?: unknown) => void) | undefined;
      await start({}, {
        checkReadiness: async () => {},
      });
      const okRes = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(okRes.statusCode).toBe(200);
      expect(vi.getTimerCount()).toBe(0);
      await app.close();

      await start({}, {
        checkReadiness: () =>
          new Promise<void>((_, reject) => {
            triggerLateReject = reject;
          }),
      });
      const timeoutResPromise = app.inject({ method: 'GET', url: '/health/ready' });
      await vi.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS + 50);
      const timeoutRes = await timeoutResPromise;
      expect(timeoutRes.statusCode).toBe(503);

      triggerLateReject?.(new Error('late DB socket failure'));
      await Promise.resolve();
      await Promise.resolve();
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });

  it('checkDatabaseReadiness enforces transaction-local statement_timeout and Prisma transaction bounds without duplicate queries', async () => {
    const executedSql: string[] = [];
    let recordedOptions: { maxWait?: number; timeout?: number } | undefined;

    const fakeTx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        executedSql.push(`${strings.join('?')}:${values.join(',')}`);
        return [{ ok: 1 }];
      }),
    };
    const fakePrisma: Pick<PrismaClient, '$transaction'> = {
      $transaction: vi.fn(async (fn: unknown, options?: { maxWait?: number; timeout?: number }) => {
        recordedOptions = options;
        const callback = fn as (tx: typeof fakeTx) => Promise<unknown>;
        return await callback(fakeTx);
      }) as unknown as PrismaClient['$transaction'],
    };

    const controller = new AbortController();
    await checkDatabaseReadiness(fakePrisma, 2_500, controller.signal);

    expect(fakePrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(recordedOptions).toEqual({ maxWait: 2_500, timeout: 2_500 });
    expect(executedSql).toEqual([
      "SELECT set_config('statement_timeout', ?, true):2500",
      'SELECT 1:',
    ]);

    controller.abort(new Error('already timed out'));
    await expect(checkDatabaseReadiness(fakePrisma, 2_500, controller.signal)).rejects.toThrow('already timed out');
    expect(fakePrisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('GET /health/ready returns 503 and skips DB check when critical configuration is invalid without leaking secrets', async () => {
    const dbCheck = vi.fn(async () => {});
    await start(
      {
        nodeEnv: 'production',
        port: 4000,
        databaseUrl: 'http://bad-scheme:secret_url_pw@db.internal/app',
        jwtSecret: 'dev_jwt_secret_key_for_eci_mycampus_local_only',
        qrHmacSecret: undefined,
        expectedAzureFdid: 'afd-eci-prod-001',
        originVerifySecret: 'bff_origin_verify_secret_987654',
      },
      { checkReadiness: dbCheck },
    );

    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(dbCheck).not.toHaveBeenCalled();
    expect(res.body).not.toContain('secret_url_pw');
    expect(res.body).not.toContain('dev_jwt_secret');
    expect(res.body).not.toContain('DATABASE_URL');
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  it('con trustProxy usa la IP real del cliente para auditoría', async () => {
    await start({ trustProxy: true });

    const res = await app.inject({ method: 'GET', url: '/probe/ip', headers: FORWARDED });

    expect(res.json().ip).toBe('203.0.113.7');
  });

  it('sin trustProxy ignora la cabecera, que un cliente directo podría falsificar', async () => {
    await start();

    const res = await app.inject({ method: 'GET', url: '/probe/ip', headers: FORWARDED });

    expect(res.json().ip).not.toBe('203.0.113.7');
  });
});

describe('Configuración de proxy', () => {
  const REQUIRED = {
    DATABASE_URL: 'postgresql://x',
    JWT_SECRET: 'secreto_de_pruebas_suficiente',
    QR_HMAC_SECRET: 'qr_hmac_secreto_pruebas_suficiente',
  };

  it('está desactivada por defecto', () => {
    expect(loadConfig(REQUIRED).trustProxy).toBe(false);
  });

  it('se activa solo con TRUST_PROXY=true', () => {
    expect(loadConfig({ ...REQUIRED, TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    expect(loadConfig({ ...REQUIRED, TRUST_PROXY: 'false' }).trustProxy).toBe(false);
  });

  it('rechaza valores ambiguos', () => {
    expect(() => loadConfig({ ...REQUIRED, TRUST_PROXY: 'yes' })).toThrow('TRUST_PROXY');
  });
});

describe('Swagger UI exposure by environment (BE-SEC-07)', () => {
  let app: FastifyInstance;

  const PROD_FDID = 'afd-eci-swagger-prod';
  const PROD_ORIGIN_SECRET = 'swagger_prod_origin_verify_secret_16';

  const startWithEnv = async (nodeEnv: AppConfig['nodeEnv']) => {
    app = await buildApp(
      {
        ...config,
        nodeEnv,
        ...(nodeEnv === 'production'
          ? { expectedAzureFdid: PROD_FDID, originVerifySecret: PROD_ORIGIN_SECRET }
          : {}),
      },
      () => ({
        modules: [
          {
            prefix: '/api/v1/probe',
            routes: async (fastify) => {
              fastify.get('/ok', async () => ({ ok: true }));
            },
            errorMessages: {
              validation: 'v',
              serialization: 's',
              uniqueConflict: 'u',
              recordNotFound: 'r',
            },
          },
        ],
        dispose: async () => {},
      }),
    );
  };

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('keeps Swagger UI available in development and test while preserving normal API routes', async () => {
    await startWithEnv('development');
    expect((await app.inject({ method: 'GET', url: '/docs' })).statusCode).toBeLessThan(400);
    expect((await app.inject({ method: 'GET', url: '/docs/json' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/probe/ok' })).statusCode).toBe(200);
    await app.close();

    await startWithEnv('test');
    expect((await app.inject({ method: 'GET', url: '/docs/json' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/probe/ok' })).statusCode).toBe(200);
  });

  it('disables Swagger UI and alternative doc endpoints in production (404) without breaking API routes', async () => {
    await startWithEnv('production');

    for (const docPath of ['/docs', '/docs/', '/docs/json', '/docs/yaml', '/docs/static/index.html']) {
      const res = await app.inject({ method: 'GET', url: docPath });
      expect(res.statusCode, docPath).toBe(404);
    }

    const apiRes = await app.inject({
      method: 'GET',
      url: '/api/v1/probe/ok',
      headers: { 'X-Azure-FDID': PROD_FDID, 'X-Origin-Verify': PROD_ORIGIN_SECRET },
    });
    expect(apiRes.statusCode).toBe(200);
    expect(apiRes.json()).toEqual({ ok: true });
    expect(apiRes.headers['x-frame-options']).toBe('DENY');
    expect(apiRes.headers['content-security-policy']).toContain("default-src 'none'");
    expect(apiRes.headers['referrer-policy']).toBe('no-referrer');
    expect(apiRes.headers['strict-transport-security']).toContain('max-age=31536000');
  });
});

describe('Azure Front Door and BFF origin protection (BE-SEC-08)', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('compares secrets with constantTimeStringEqual across equal, empty, unicode, and different lengths', () => {
    expect(constantTimeStringEqual('origin-secret-123456', 'origin-secret-123456')).toBe(true);
    expect(constantTimeStringEqual('origin-secret-123457', 'origin-secret-123456')).toBe(false);
    expect(constantTimeStringEqual('short', 'origin-secret-123456')).toBe(false);
    expect(constantTimeStringEqual('', 'origin-secret-123456')).toBe(false);
    expect(constantTimeStringEqual('clave-áéíóú-12345', 'clave-áéíóú-12345')).toBe(true);
  });

  it('blocks /api/v1/* with 403 without valid X-Azure-FDID and X-Origin-Verify while keeping /health* open', async () => {
    const fdid = 'afd-eci-prod-001';
    const originSecret = 'bff_origin_verify_secret_987654';

    app = await buildApp(
      {
        ...config,
        nodeEnv: 'production',
        port: 4000,
        databaseUrl: 'postgresql://ecimycampus_app:dbsecret@pgbouncer-host:6432/ecimycampus?pgbouncer=true',
        jwtSecret: 'prod_jwt_secret_longer_than_sixteen',
        qrHmacSecret: 'prod_qr_secret_longer_than_sixteen',
        allowLocalLogin: false,
        allowLocalRegistration: false,
        microsoft: {
          isConfigured: true,
          clientId: 'prod-client-id',
          clientSecret: 'prod-client-secret',
          allowedTenants: ['prod-tenant-id'],
          redirectUri: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
        },
        expectedAzureFdid: fdid,
        originVerifySecret: originSecret,
      },
      () => ({
        modules: [
          {
            prefix: '/api/v1/probe',
            routes: async (fastify) => {
              fastify.get('/ok', async () => ({ ok: true }));
            },
            errorMessages: {
              validation: 'v',
              serialization: 's',
              uniqueConflict: 'u',
              recordNotFound: 'r',
            },
          },
        ],
        checkReadiness: async () => {},
        dispose: async () => {},
      }),
    );

    // Health checks remain accessible for Azure Container Apps without origin headers
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/health?probe=aca' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/health/ready' })).statusCode).toBe(200);

    // Unauthorized direct calls to /api/v1/* are rejected with 403
    const invalidCombinations: Record<string, string | string[]>[] = [
      {},
      { 'x-azure-fdid': fdid },
      { 'x-origin-verify': originSecret },
      { 'x-azure-fdid': 'wrong-fdid', 'x-origin-verify': originSecret },
      { 'x-azure-fdid': fdid, 'x-origin-verify': 'wrong-secret' },
      { 'x-azure-fdid': fdid, 'x-origin-verify': [originSecret, 'extra'] },
    ];

    for (const headers of invalidCombinations) {
      const blocked = await app.inject({
        method: 'GET',
        url: '/api/v1/probe/ok',
        headers,
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json()).toMatchObject({
        status: 403,
        error: 'Forbidden',
        code: 'ORIGIN_VERIFICATION_FAILED',
      });
      expect(blocked.body).not.toContain(originSecret);
      expect(blocked.body).not.toContain(fdid);
    }

    // Legitimate Azure Front Door + BFF proxy request passes
    const allowed = await app.inject({
      method: 'GET',
      url: '/api/v1/probe/ok',
      headers: {
        'X-Azure-FDID': fdid,
        'X-Origin-Verify': originSecret,
      },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual({ ok: true });
  });

  it('fails fast on buildApp in production when EXPECTED_AZURE_FDID or ORIGIN_VERIFY_SECRET is missing', async () => {
    const emptyContainer = () => ({ modules: [], dispose: async () => {} });
    const baseProd: AppConfig = {
      ...config,
      nodeEnv: 'production',
      port: 4000,
      databaseUrl: 'postgresql://ecimycampus_app:dbsecret@pgbouncer-host:6432/ecimycampus?pgbouncer=true',
      jwtSecret: 'prod_jwt_secret_longer_than_sixteen',
      qrHmacSecret: 'prod_qr_secret_longer_than_sixteen',
      allowLocalLogin: false,
      allowLocalRegistration: false,
    };

    await expect(buildApp({ ...baseProd }, emptyContainer)).rejects.toThrow('EXPECTED_AZURE_FDID');
    await expect(buildApp({ ...baseProd, expectedAzureFdid: 'fdid-only' }, emptyContainer)).rejects.toThrow(
      'ORIGIN_VERIFY_SECRET',
    );
    await expect(
      buildApp({ ...baseProd, originVerifySecret: 'origin_secret_at_least_16_chars' }, emptyContainer),
    ).rejects.toThrow('EXPECTED_AZURE_FDID');
    await expect(
      buildApp({ ...baseProd, expectedAzureFdid: '   ', originVerifySecret: '   ' }, emptyContainer),
    ).rejects.toThrow('EXPECTED_AZURE_FDID');
  });
});

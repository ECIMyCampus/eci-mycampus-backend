import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type AppContainer } from '../../src/app';
import { loadConfig, type AppConfig } from '../../src/config/env';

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

  it('GET /health/ready returns 200 in production mode when critical config and DB probe succeed', async () => {
    await start(
      {
        nodeEnv: 'production',
        port: 4000,
        databaseUrl: 'postgresql://appuser:dbsecret@postgres-host:5432/ecimycampus',
        jwtSecret: 'prod_jwt_secret_longer_than_sixteen',
        qrHmacSecret: 'prod_qr_secret_longer_than_sixteen',
      },
      { checkReadiness: async () => {} },
    );

    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready' });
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

  it('GET /health/ready returns 503 when database readiness probe exceeds timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await start({}, {
        checkReadiness: () => new Promise<void>(() => {}),
      });

      const responsePromise = app.inject({ method: 'GET', url: '/health/ready' });
      await vi.advanceTimersByTimeAsync(3_100);
      const res = await responsePromise;

      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ status: 503, error: 'Service Unavailable' });
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    } finally {
      vi.useRealTimers();
    }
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

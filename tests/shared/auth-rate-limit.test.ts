import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import { loadConfig, type AppConfig } from '../../src/config/env';
import { DEFAULT_ERROR_MESSAGES } from '../../src/shared/errors/error-handler';

const config = (authRateLimit?: AppConfig['authRateLimit']): AppConfig => ({
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
  authRateLimit,
});

describe('límite estricto de intentos en autenticación', () => {
  let app: FastifyInstance;

  const start = async (limit: AppConfig['authRateLimit']) => {
    app = await buildApp(config(limit), () => ({
      modules: [
        {
          prefix: '/api/v1/auth',
          errorMessages: DEFAULT_ERROR_MESSAGES,
          routes: async (fastify) => {
            fastify.post('/login', async () => ({ ok: true }));
            fastify.post('/register', async () => ({ ok: true }));
            fastify.post('/forgot-password', async () => ({ ok: true }));
            fastify.post('/refresh', async () => ({ ok: true }));
            fastify.get('/me', async () => ({ ok: true }));
          },
        },
      ],
      dispose: async () => {},
    }));
  };

  const post = (url: string, ip = '10.0.0.1') =>
    app.inject({ method: 'POST', url: `/api/v1/auth${url}`, remoteAddress: ip });

  afterEach(async () => {
    await app.close();
  });

  it('responde 429 en el formato de error estándar, con Retry-After, al pasar el límite', async () => {
    await start({ max: 3, windowSeconds: 60 });

    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await post('/login')).statusCode);
    const blocked = await post('/login');

    expect(codes).toEqual([200, 200, 200]);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({
      status: 429,
      error: 'Too Many Requests',
      path: '/api/v1/auth/login',
    });
    expect(blocked.json().mensaje).toMatch(/Demasiados intentos\. Vuelve a intentarlo en \d+ segundos\./);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it.each(['/register', '/forgot-password'])('%s también tiene el límite estricto', async (url) => {
    await start({ max: 2, windowSeconds: 60 });

    await post(url);
    await post(url);

    expect((await post(url)).statusCode).toBe(429);
  });

  it('cada IP tiene su propio contador', async () => {
    await start({ max: 2, windowSeconds: 60 });

    await post('/login', '10.0.0.1');
    await post('/login', '10.0.0.1');

    expect((await post('/login', '10.0.0.1')).statusCode).toBe(429);
    expect((await post('/login', '10.0.0.2')).statusCode).toBe(200);
  });

  it('los intentos de una ruta no gastan el límite de otra', async () => {
    await start({ max: 2, windowSeconds: 60 });

    await post('/login');
    await post('/login');

    expect((await post('/login')).statusCode).toBe(429);
    expect((await post('/register')).statusCode).toBe(200);
  });

  it('refresh y las lecturas no llevan el límite estricto', async () => {
    await start({ max: 2, windowSeconds: 60 });

    for (let i = 0; i < 6; i++) expect((await post('/refresh')).statusCode).toBe(200);
    for (let i = 0; i < 6; i++) {
      expect((await app.inject({ method: 'GET', url: '/api/v1/auth/me' })).statusCode).toBe(200);
    }
  });

  it('se recupera cuando termina la ventana', async () => {
    await start({ max: 1, windowSeconds: 1 });

    await post('/login');
    expect((await post('/login')).statusCode).toBe(429);
    await new Promise((resolve) => setTimeout(resolve, 1100));

    expect((await post('/login')).statusCode).toBe(200);
  });
});

describe('configuración del límite', () => {
  const base = {
    DATABASE_URL: 'postgresql://x',
    JWT_SECRET: 'test_secret_with_more_than_16_chars',
    QR_HMAC_SECRET: 'test_qr_hmac_with_more_than_16_chars',
  };

  it('por defecto son 10 intentos por 60 segundos', () => {
    expect(loadConfig(base).authRateLimit).toEqual({ max: 10, windowSeconds: 60 });
  });

  it('se puede cambiar por variables de entorno', () => {
    const cfg = loadConfig({ ...base, AUTH_RATE_LIMIT_MAX: '30', AUTH_RATE_LIMIT_WINDOW_SECONDS: '120' });

    expect(cfg.authRateLimit).toEqual({ max: 30, windowSeconds: 120 });
  });

  it('rechaza valores que no son números positivos', () => {
    expect(() => loadConfig({ ...base, AUTH_RATE_LIMIT_MAX: '0' })).toThrow('AUTH_RATE_LIMIT_MAX');
    expect(() => loadConfig({ ...base, AUTH_RATE_LIMIT_MAX: 'muchos' })).toThrow('AUTH_RATE_LIMIT_MAX');
  });
});

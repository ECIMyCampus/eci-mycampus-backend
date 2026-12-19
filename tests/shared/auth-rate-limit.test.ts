import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app';
import { loadConfig, type AppConfig } from '../../src/config/env';
import { DEFAULT_ERROR_MESSAGES } from '../../src/shared/errors/error-handler';

const config = (
  overrides: Partial<Pick<AppConfig, 'authRateLimit' | 'rateLimits' | 'trustProxy'>> = {},
): AppConfig => ({
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  qrHmacSecret: 'test_qr_hmac_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
  ...overrides,
});

describe('granular rate limiting (auth, refresh, registrations, global, and TRUST_PROXY)', () => {
  let app: FastifyInstance;

  const start = async (overrides: Partial<Pick<AppConfig, 'authRateLimit' | 'rateLimits' | 'trustProxy'>> = {}) => {
    app = await buildApp(config(overrides), () => ({
      modules: [
        {
          prefix: '/api/v1/auth',
          errorMessages: DEFAULT_ERROR_MESSAGES,
          routes: async (fastify) => {
            fastify.post('/login', async () => ({ ok: true }));
            fastify.post('/register', async () => ({ ok: true }));
            fastify.post('/forgot-password', async () => ({ ok: true }));
            fastify.post('/refresh', async () => ({ ok: true }));
            fastify.post('/microsoft/accept', async () => ({ ok: true }));
            fastify.get('/me', async () => ({ ok: true }));
          },
        },
        {
          prefix: '/api/v1/events',
          errorMessages: DEFAULT_ERROR_MESSAGES,
          routes: async (fastify) => {
            fastify.post('/:id/register', async () => ({ ok: true }));
            fastify.post('/:id/registrations', async () => ({ ok: true }));
          },
        },
        {
          prefix: '/api/v1/registrations',
          errorMessages: DEFAULT_ERROR_MESSAGES,
          routes: async (fastify) => {
            fastify.post('/events/:id', async () => ({ ok: true }));
          },
        },
      ],
      dispose: async () => {},
    }));
  };

  const post = (
    url: string,
    opts: { ip?: string; payload?: Record<string, unknown>; headers?: Record<string, string> } = {},
  ) =>
    app.inject({
      method: 'POST',
      url,
      remoteAddress: opts.ip ?? '10.0.0.1',
      headers: opts.headers,
      payload: opts.payload ?? {},
    });

  const authHeaderFor = (userId: string) =>
    `Bearer ${app.jwt.sign({ id: userId, email: `${userId}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE' })}`;

  afterEach(async () => {
    if (app) await app.close();
  });

  it('responds 429 in standard error format with Retry-After when limit is exceeded', async () => {
    await start({ authRateLimit: { max: 3, windowSeconds: 60 } });

    const codes = [];
    for (let i = 0; i < 3; i++) {
      codes.push((await post('/api/v1/auth/login', { payload: { email: 'uno@mail.escuelaing.edu.co' } })).statusCode);
    }
    const blocked = await post('/api/v1/auth/login', { payload: { email: 'uno@mail.escuelaing.edu.co' } });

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

  it.each(['/api/v1/auth/register', '/api/v1/auth/forgot-password', '/api/v1/auth/microsoft/accept'])(
    '%s also enforces the strict rate limit',
    async (url) => {
    await start({ authRateLimit: { max: 2, windowSeconds: 60 } });

    await post(url);
    await post(url);

    expect((await post(url)).statusCode).toBe(429);
  });

  it('on POST /auth/login two distinct emails from the same IP do not block each other', async () => {
    await start({ authRateLimit: { max: 2, windowSeconds: 60 } });

    await post('/api/v1/auth/login', { ip: '190.1.1.10', payload: { email: 'a@mail.escuelaing.edu.co' } });
    await post('/api/v1/auth/login', { ip: '190.1.1.10', payload: { email: 'a@mail.escuelaing.edu.co' } });

    expect(
      (await post('/api/v1/auth/login', { ip: '190.1.1.10', payload: { email: 'A@mail.escuelaing.edu.co' } }))
        .statusCode,
    ).toBe(429);
    expect(
      (await post('/api/v1/auth/login', { ip: '190.1.1.10', payload: { email: 'b@mail.escuelaing.edu.co' } }))
        .statusCode,
    ).toBe(200);
  });

  it('each IP has its own counter on IP-based routes', async () => {
    await start({ authRateLimit: { max: 2, windowSeconds: 60 } });

    await post('/api/v1/auth/register', { ip: '10.0.0.1' });
    await post('/api/v1/auth/register', { ip: '10.0.0.1' });

    expect((await post('/api/v1/auth/register', { ip: '10.0.0.1' })).statusCode).toBe(429);
    expect((await post('/api/v1/auth/register', { ip: '10.0.0.2' })).statusCode).toBe(200);
  });

  it('POST /auth/refresh uses its own counter independent from login', async () => {
    await start({
      rateLimits: {
        global: { max: 100, windowSeconds: 60 },
        auth: { max: 2, windowSeconds: 60 },
        refresh: { max: 4, windowSeconds: 60 },
        registration: { max: 20, windowSeconds: 60 },
      },
    });

    for (let i = 0; i < 4; i++) {
      expect((await post('/api/v1/auth/refresh')).statusCode).toBe(200);
    }
    const blocked = await post('/api/v1/auth/refresh');
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it.each([
    '/api/v1/events/evt-1/register',
    '/api/v1/events/evt-1/registrations',
    '/api/v1/registrations/events/evt-1',
  ])(
    'applies dedicated registration rate limit on %s per user',
    async (url) => {
      await start({
        rateLimits: {
          global: { max: 100, windowSeconds: 60 },
          auth: { max: 10, windowSeconds: 60 },
          refresh: { max: 30, windowSeconds: 60 },
          registration: { max: 2, windowSeconds: 60 },
        },
      });

      const u1 = { authorization: authHeaderFor('user-1') };
      const u2 = { authorization: authHeaderFor('user-2') };

      expect((await post(url, { ip: '10.0.0.1', headers: u1 })).statusCode).toBe(200);
      expect((await post(url, { ip: '10.0.0.1', headers: u1 })).statusCode).toBe(200);
      expect((await post(url, { ip: '10.0.0.1', headers: u1 })).statusCode).toBe(429);
      // Another user on the same IP retains their own request quota
      expect((await post(url, { ip: '10.0.0.1', headers: u2 })).statusCode).toBe(200);
    },
  );

  it('global limit separates counters by authenticated user and by IP for anonymous callers', async () => {
    await start({
      rateLimits: {
        global: { max: 2, windowSeconds: 60 },
        auth: { max: 10, windowSeconds: 60 },
        refresh: { max: 30, windowSeconds: 60 },
        registration: { max: 20, windowSeconds: 60 },
      },
    });

    const u1 = { authorization: authHeaderFor('user-a') };
    const u2 = { authorization: authHeaderFor('user-b') };

    await app.inject({ method: 'GET', url: '/api/v1/auth/me', remoteAddress: '10.0.0.5', headers: u1 });
    await app.inject({ method: 'GET', url: '/api/v1/auth/me', remoteAddress: '10.0.0.5', headers: u1 });
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/auth/me', remoteAddress: '10.0.0.5', headers: u1 })).statusCode,
    ).toBe(429);
    // Same IP but different authenticated user is not blocked
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/auth/me', remoteAddress: '10.0.0.5', headers: u2 })).statusCode,
    ).toBe(200);
    // Anonymous on same IP does not share counter with user-a either
    expect((await app.inject({ method: 'GET', url: '/api/v1/auth/me', remoteAddress: '10.0.0.5' })).statusCode).toBe(
      200,
    );
  });

  it('honors X-Forwarded-For only when TRUST_PROXY is enabled', async () => {
    await start({ authRateLimit: { max: 1, windowSeconds: 60 }, trustProxy: true });
    expect((await post('/api/v1/auth/register', { ip: '10.0.0.1', headers: { 'x-forwarded-for': '203.0.113.10' } })).statusCode).toBe(200);
    expect((await post('/api/v1/auth/register', { ip: '10.0.0.1', headers: { 'x-forwarded-for': '203.0.113.10' } })).statusCode).toBe(429);
    // Another real IP behind the same ingress passes
    expect((await post('/api/v1/auth/register', { ip: '10.0.0.1', headers: { 'x-forwarded-for': '203.0.113.11' } })).statusCode).toBe(200);
    await app.close();

    // With TRUST_PROXY=false spoofed X-Forwarded-For is ignored
    await start({ authRateLimit: { max: 1, windowSeconds: 60 }, trustProxy: false });
    expect((await post('/api/v1/auth/register', { ip: '10.0.0.9', headers: { 'x-forwarded-for': '203.0.113.10' } })).statusCode).toBe(200);
    expect((await post('/api/v1/auth/register', { ip: '10.0.0.9', headers: { 'x-forwarded-for': '203.0.113.11' } })).statusCode).toBe(429);
  });

  it('recovers after the time window expires', async () => {
    await start({ authRateLimit: { max: 1, windowSeconds: 1 } });

    await post('/api/v1/auth/login', { payload: { email: 'win@mail.escuelaing.edu.co' } });
    expect((await post('/api/v1/auth/login', { payload: { email: 'win@mail.escuelaing.edu.co' } })).statusCode).toBe(
      429,
    );
    await new Promise((resolve) => setTimeout(resolve, 1100));

    expect((await post('/api/v1/auth/login', { payload: { email: 'win@mail.escuelaing.edu.co' } })).statusCode).toBe(
      200,
    );
  });

  it('enforces admin rate limit (<= 60 req/min default and configurable) and strict limit on /users/me/data (§3.3)', async () => {
    const adminApp = await buildApp(
      config({
        rateLimits: {
          global: { max: 200, windowSeconds: 60 },
          admin: { max: 3, windowSeconds: 60 },
          selfDataExport: { max: 2, windowSeconds: 60 },
        },
      }),
      () => ({
        modules: [
          {
            prefix: '/api/v1/admin/users',
            errorMessages: DEFAULT_ERROR_MESSAGES,
            routes: async (fastify) => {
              fastify.get('/:id/data-export', async () => ({ ok: true }));
              fastify.delete('/:id/anonymize', async () => ({ ok: true }));
            },
          },
          {
            prefix: '/api/v1/users',
            errorMessages: DEFAULT_ERROR_MESSAGES,
            routes: async (fastify) => {
              fastify.get('/me/data', async () => ({ ok: true }));
            },
          },
        ],
        dispose: async () => {},
      }),
    );

    try {
      const adminOne = `Bearer ${adminApp.jwt.sign({ id: 'adm-1', email: 'a1@escuelaing.edu.co', role: 'ADMIN' })}`;
      const adminTwo = `Bearer ${adminApp.jwt.sign({ id: 'adm-2', email: 'a2@escuelaing.edu.co', role: 'ADMIN' })}`;
      const stdUser = `Bearer ${adminApp.jwt.sign({ id: 'est-1', email: 'e1@mail.escuelaing.edu.co', role: 'ESTUDIANTE' })}`;

      for (let i = 0; i < 3; i++) {
        expect(
          (
            await adminApp.inject({
              method: 'GET',
              url: '/api/v1/admin/users/11111111-1111-4111-8111-111111111111/data-export',
              headers: { authorization: adminOne },
            })
          ).statusCode,
        ).toBe(200);
      }
      const blockedAdmin = await adminApp.inject({
        method: 'GET',
        url: '/api/v1/admin/users/11111111-1111-4111-8111-111111111111/data-export',
        headers: { authorization: adminOne },
      });
      expect(blockedAdmin.statusCode).toBe(429);
      expect(Number(blockedAdmin.headers['retry-after'])).toBeGreaterThan(0);

      // Second administrator keeps an independent quota on the same IP.
      expect(
        (
          await adminApp.inject({
            method: 'DELETE',
            url: '/api/v1/admin/users/11111111-1111-4111-8111-111111111111/anonymize',
            headers: { authorization: adminTwo },
          })
        ).statusCode,
      ).toBe(200);

      // Transitional endpoint /users/me/data (§3.3) applies its own strict limit.
      expect(
        (await adminApp.inject({ method: 'GET', url: '/api/v1/users/me/data', headers: { authorization: stdUser } }))
          .statusCode,
      ).toBe(200);
      expect(
        (await adminApp.inject({ method: 'GET', url: '/api/v1/users/me/data', headers: { authorization: stdUser } }))
          .statusCode,
      ).toBe(200);
      expect(
        (await adminApp.inject({ method: 'GET', url: '/api/v1/users/me/data', headers: { authorization: stdUser } }))
          .statusCode,
      ).toBe(429);
    } finally {
      await adminApp.close();
    }
  });

  it('uses default cap of 60 req/min on /api/v1/admin/* routes when not overridden in config', async () => {
    await start({
      rateLimits: {
        global: { max: 200, windowSeconds: 60 },
      },
    });
    const adminApp = await buildApp(
      config({
        rateLimits: { global: { max: 200, windowSeconds: 60 } },
      }),
      () => ({
        modules: [
          {
            prefix: '/api/v1/admin/users',
            errorMessages: DEFAULT_ERROR_MESSAGES,
            routes: async (fastify) => {
              fastify.get('/:id/data-export', async () => ({ ok: true }));
            },
          },
        ],
        dispose: async () => {},
      }),
    );

    try {
      const adminHdr = {
        authorization: `Bearer ${adminApp.jwt.sign({ id: 'adm-60', email: 'a60@escuelaing.edu.co', role: 'ADMIN' })}`,
      };
      for (let i = 0; i < 60; i++) {
        expect(
          (
            await adminApp.inject({
              method: 'GET',
              url: '/api/v1/admin/users/11111111-1111-4111-8111-111111111111/data-export',
              headers: adminHdr,
            })
          ).statusCode,
        ).toBe(200);
      }
      const sixtyFirst = await adminApp.inject({
        method: 'GET',
        url: '/api/v1/admin/users/11111111-1111-4111-8111-111111111111/data-export',
        headers: adminHdr,
      });
      expect(sixtyFirst.statusCode).toBe(429);
    } finally {
      await adminApp.close();
    }
  });
  it('enforces pre-auth IP rate limiting before jwtVerify/verifyActorSession and exempts /health', async () => {
    const verifyActorSession = vi.fn(async (id: string) => ({
      id,
      affiliation: 'ESTUDIANTE' as const,
      permissions: [],
      isActive: true,
      tokenVersion: 1,
    }));

    const preAuthApp = await buildApp(
      config({
        rateLimits: {
          global: { max: 100, windowSeconds: 60 },
          preAuth: { max: 2, windowSeconds: 60 },
        },
      }),
      () => ({
        verifyActorSession,
        modules: [
          {
            prefix: '/api/v1/auth',
            errorMessages: DEFAULT_ERROR_MESSAGES,
            routes: async (fastify) => {
              fastify.get('/me', async () => ({ ok: true }));
            },
          },
        ],
        dispose: async () => {},
      }),
    );

    try {
      const tokenFor = (userId: string) =>
        `Bearer ${preAuthApp.jwt.sign({
          id: userId,
          email: `${userId}@mail.escuelaing.edu.co`,
          role: 'ESTUDIANTE',
          tokenVersion: 1,
        })}`;

      const hdr = { authorization: tokenFor('burst-user') };
      expect((await preAuthApp.inject({ method: 'GET', url: '/api/v1/auth/me', remoteAddress: '10.9.0.1', headers: hdr })).statusCode).toBe(200);
      expect((await preAuthApp.inject({ method: 'GET', url: '/api/v1/auth/me', remoteAddress: '10.9.0.1', headers: hdr })).statusCode).toBe(200);
      expect(verifyActorSession).toHaveBeenCalledTimes(2);

      // Third Bearer request from the same IP is blocked before invoking verifyActorSession (DB lookup).
      const blocked = await preAuthApp.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        remoteAddress: '10.9.0.1',
        headers: { authorization: 'Bearer forged.invalid.token' },
      });
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(blocked.json()).toMatchObject({
        status: 429,
        error: 'Too Many Requests',
        path: '/api/v1/auth/me',
      });
      expect(verifyActorSession).toHaveBeenCalledTimes(2);

      // Health probes (without Authorization) remain unthrottled for the same IP.
      expect(
        (await preAuthApp.inject({ method: 'GET', url: '/health', remoteAddress: '10.9.0.1' })).statusCode,
      ).toBe(200);
      expect(verifyActorSession).toHaveBeenCalledTimes(2);

      // A different IP retains its own pre-auth quota.
      expect(
        (await preAuthApp.inject({ method: 'GET', url: '/api/v1/auth/me', remoteAddress: '10.9.0.2', headers: hdr })).statusCode,
      ).toBe(200);
      expect(verifyActorSession).toHaveBeenCalledTimes(3);
    } finally {
      await preAuthApp.close();
    }
  });
});

describe('rate limit configuration', () => {
  const base = {
    DATABASE_URL: 'postgresql://x',
    JWT_SECRET: 'test_secret_with_more_than_16_chars',
    QR_HMAC_SECRET: 'test_qr_hmac_with_more_than_16_chars',
  };

  it('defaults to 10 attempts per 60 seconds', () => {
    expect(loadConfig(base).authRateLimit).toEqual({ max: 10, windowSeconds: 60 });
  });

  it('can be configured through environment variables', () => {
    const cfg = loadConfig({ ...base, AUTH_RATE_LIMIT_MAX: '30', AUTH_RATE_LIMIT_WINDOW_SECONDS: '120' });

    expect(cfg.authRateLimit).toEqual({ max: 30, windowSeconds: 120 });
  });

  it('rejects non-positive numbers', () => {
    expect(() => loadConfig({ ...base, AUTH_RATE_LIMIT_MAX: '0' })).toThrow('AUTH_RATE_LIMIT_MAX');
    expect(() => loadConfig({ ...base, AUTH_RATE_LIMIT_MAX: 'muchos' })).toThrow('AUTH_RATE_LIMIT_MAX');
  });

  it('PR-7.4: exempts /health probes without Authorization from global limit and applies Cache-Control: private, no-store on /api/v1/*', async () => {
    const healthApp = await buildApp(
      config({
        rateLimits: {
          global: { max: 1, windowSeconds: 60 },
        },
      }),
      () => ({
        modules: [
          {
            prefix: '/api/v1/private',
            errorMessages: DEFAULT_ERROR_MESSAGES,
            routes: async (fastify) => {
              fastify.get('/ping', async () => ({ ok: true }));
            },
          },
        ],
        dispose: async () => {},
      }),
    );

    try {
      expect((await healthApp.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
      expect((await healthApp.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
      expect((await healthApp.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);

      const apiRes = await healthApp.inject({ method: 'GET', url: '/api/v1/private/ping' });
      expect(apiRes.statusCode).toBe(200);
      expect(apiRes.headers['cache-control']).toBe('private, no-store');

      const blockedRes = await healthApp.inject({ method: 'GET', url: '/api/v1/private/ping' });
      expect(blockedRes.statusCode).toBe(429);
    } finally {
      await healthApp.close();
    }
  });
});

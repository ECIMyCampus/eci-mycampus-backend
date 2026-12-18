import { Writable } from 'node:stream';
import { Prisma } from '@prisma/client';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { buildApp } from '../../src/app';
import type { AppConfig } from '../../src/config/env';
import { BusinessRuleException, ForbiddenException } from '../../src/shared/errors/app.exception';
import {
  assertHasCapability,
  resolveAdminActorId,
  type AuthorizedActor,
} from '../../src/shared/security/identity';
import { DEFAULT_ERROR_MESSAGES, registerErrorHandler, type ErrorMessages } from '../../src/shared/errors/error-handler';
import {
  authenticationPlugin,
  currentActor,
  requireAuth,
  requireCapabilities,
} from '../../src/shared/security/auth.guard';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

const customMessages: ErrorMessages = {
  validation: 'validación propia',
  serialization: 'serialización propia',
  uniqueConflict: 'conflicto propio',
  recordNotFound: 'registro propio',
};

const prismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('fallo', { code, clientVersion: 'test' });

async function probeRoutes(fastify: FastifyInstance): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.get('/rule', async () => {
    throw new BusinessRuleException('regla');
  });
  app.get('/unique', async () => {
    throw prismaError('P2002');
  });
  app.get('/missing', async () => {
    throw prismaError('P2025');
  });
  app.get('/boom', async () => {
    throw new Error('internal detail');
  });
  app.get('/query', { schema: { querystring: z.object({ n: z.coerce.number() }) } }, async () => ({ ok: true }));
  app.get(
    '/bad-output',
    { schema: { response: { 200: z.object({ n: z.number() }) } } },
    async () => ({ n: 'no-numero' }) as unknown as { n: number },
  );
  app.post('/json', async () => ({ ok: true }));
  app.get('/public', async (request) => ({ actor: request.actor }));
  app.get('/private', { preHandler: requireAuth }, async (request) => ({ id: currentActor(request).id }));
  app.get('/admin', { preHandler: requireCapabilities('ADMINISTRADOR') }, async () => ({ ok: true }));
}

describe('buildApp (monolith core)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp(config, () => ({
      modules: [{ prefix: '/probe', routes: probeRoutes, errorMessages: customMessages }],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  const get = (url: string, authorization?: string) =>
    app.inject({ method: 'GET', url, headers: authorization !== undefined ? { authorization } : {} });

  it('GET /health identifies the single process', async () => {
    const res = await get('/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', service: 'eci-mycampus-backend' });
  });

  it('GET /docs/json exposes the OpenAPI specification', async () => {
    const res = await get('/docs/json');
    expect(res.statusCode).toBe(200);
    expect(res.json().info.title).toBe('ECI-MyCampus API');
  });

  it('unknown route responds with ErrorResponseDTO', async () => {
    const res = await get('/no-existe');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ status: 404, error: 'Not Found', path: '/no-existe' });
  });

  it('translates domain exceptions', async () => {
    const res = await get('/probe/rule');
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: 'Unprocessable Entity', mensaje: 'regla' });
  });

  it('uses module messages for validation and database errors', async () => {
    const validation = await get('/probe/query?n=abc');
    expect(validation.statusCode).toBe(400);
    expect(validation.json().mensaje).toBe(customMessages.validation);
    expect(validation.json().detalles[0].campo).toBe('querystring.n');

    const unique = await get('/probe/unique');
    expect(unique.statusCode).toBe(409);
    expect(unique.json().mensaje).toBe(customMessages.uniqueConflict);

    const missing = await get('/probe/missing');
    expect(missing.statusCode).toBe(404);
    expect(missing.json().mensaje).toBe(customMessages.recordNotFound);

    const output = await get('/probe/bad-output');
    expect(output.statusCode).toBe(500);
    expect(output.json().mensaje).toBe(customMessages.serialization);
  });

  it('does not leak internal message on unexpected errors', async () => {
    const res = await get('/probe/boom');
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('internal detail');
  });

  it('responds 400 with error contract on malformed JSON', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/probe/json',
      headers: { 'content-type': 'application/json' },
      payload: '{mal',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ status: 400, error: 'Bad Request' });
  });

  it('applies shared guards and never downgrades an invalid Bearer token to anonymous', async () => {
    const validToken = app.jwt.sign({ id: 'u1', role: 'ESTUDIANTE' });
    const student = `Bearer ${validToken}`;
    const expiredJwt = `Bearer ${app.jwt.sign({ id: 'u1', role: 'ESTUDIANTE' }, { expiresIn: '-10s' })}`;
    const wrongSignatureJwt = `Bearer ${app.jwt.sign({ id: 'u1', role: 'ESTUDIANTE' }).slice(0, -4)}AAAA`;
    const invalidClaims = `Bearer ${app.jwt.sign({ id: 'u1', role: 'INEXISTENTE' })}`;

    // Missing Authorization header: allowed on public route, rejected 401 on protected route.
    const publicAnon = await get('/probe/public');
    expect(publicAnon.statusCode).toBe(200);
    expect(publicAnon.json()).toEqual({ actor: null });
    expect((await get('/probe/private')).statusCode).toBe(401);

    // Valid token: access on both routes.
    expect((await get('/probe/public', student)).json()).toMatchObject({ actor: { id: 'u1', role: 'ESTUDIANTE' } });
    expect((await get('/probe/private', student)).json()).toEqual({ id: 'u1' });
    expect((await get('/probe/admin')).statusCode).toBe(401);
    expect((await get('/probe/admin', student)).statusCode).toBe(403);
    expect(
      (await get('/probe/admin', `Bearer ${app.jwt.sign({ id: 'u-fake', role: 'ADMIN', permissions: [] })}`)).statusCode,
    ).toBe(403);
    expect(
      (
        await get(
          '/probe/admin',
          `Bearer ${app.jwt.sign({ id: 'u-adm', role: 'DOCENTE', permissions: ['ADMINISTRADOR'] })}`,
        )
      ).statusCode,
    ).toBe(200);

    // Invalid, expired, malformed, or incomplete Bearer: ALWAYS 401 on both protected and public routes without leaking details.
    const invalidHeaders = [
      wrongSignatureJwt,
      expiredJwt,
      'Bearer basura',
      'Bearer a.b',
      'Bearer',
      'Bearer   ',
      'Basic dXNlcjpwYXNz',
      '',
      invalidClaims,
    ];
    for (const authHeader of invalidHeaders) {
      for (const path of ['/probe/private', '/probe/public']) {
        const res = await get(path, authHeader);
        expect(res.statusCode, `${path} with "${authHeader}"`).toBe(401);
        expect(res.json()).toMatchObject({ status: 401, error: 'Unauthorized', path });
        expect(res.body).not.toContain('jwtVerify');
        expect(res.body).not.toContain('INEXISTENTE');
        expect(res.body).not.toContain('dXNlcjpwYXNz');
        expect(res.body).not.toContain('basura');
      }
    }
  });

  it('CORS preflight permits PATCH used by moderation routes', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/probe/rule',
      headers: { origin: 'http://cliente.test', 'access-control-request-method': 'PATCH' },
    });

    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-methods']).toContain('PATCH');
  });

  it('default messages remain available', () => {
    expect(DEFAULT_ERROR_MESSAGES.validation).toBe('La solicitud contiene datos inválidos.');
  });

  it('never leaks tokens, signatures, or claims in logs when rejecting an invalid or malformed JWT', async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const loggedApp = Fastify({ logger: { level: 'debug', stream } });
    registerErrorHandler(loggedApp);
    await loggedApp.register(jwt, { secret: 'secret_value_for_log_check_123456' });
    await loggedApp.register(authenticationPlugin);
    loggedApp.get('/public', async (req) => ({ actor: req.actor }));

    try {
      const secretPayloadToken = loggedApp.jwt.sign({
        id: 'secret-user-id',
        email: 'secreto@escuelaing.edu.co',
        role: 'ROLE_INEXISTENTE',
      });
      const expiredRaw = loggedApp.jwt.sign({ id: 'exp-user-99', role: 'ESTUDIANTE' }, { expiresIn: '-10s' });

      expect(
        (await loggedApp.inject({ method: 'GET', url: '/public', headers: { authorization: `Bearer ${secretPayloadToken}` } }))
          .statusCode,
      ).toBe(401);
      expect(
        (await loggedApp.inject({ method: 'GET', url: '/public', headers: { authorization: `Bearer ${expiredRaw}` } }))
          .statusCode,
      ).toBe(401);
      expect(
        (await loggedApp.inject({ method: 'GET', url: '/public', headers: { authorization: 'Bearer malformed_secret_part' } }))
          .statusCode,
      ).toBe(401);

      const allLogs = chunks.join('\n');
      expect(allLogs).toContain('invalid_or_expired_jwt');
      expect(allLogs).not.toContain(secretPayloadToken);
      expect(allLogs).not.toContain(expiredRaw);
      expect(allLogs).not.toContain('ROLE_INEXISTENTE');
      expect(allLogs).not.toContain('secreto@escuelaing.edu.co');
      expect(allLogs).not.toContain('malformed_secret_part');
    } finally {
      await loggedApp.close();
    }
  });

  it('enforces CI-08 with verifyActorSession (tokenVersion, isActive, fail-closed) and requireCapabilities', async () => {
    let state: {
      isActive: boolean;
      tokenVersion: number;
      affiliation: 'ESTUDIANTE' | 'PERSONAL';
      permissions: ('PUBLICADOR' | 'APROBADOR' | 'ADMINISTRADOR')[];
    } | null = {
      isActive: true,
      tokenVersion: 2,
      affiliation: 'PERSONAL',
      permissions: ['PUBLICADOR'],
    };
    let shouldThrow = false;

    const sessionApp = await buildApp(config, () => ({
      modules: [
        {
          prefix: '/session',
          errorMessages: DEFAULT_ERROR_MESSAGES,
          routes: async (fastify) => {
            fastify.get('/me', { preHandler: requireAuth }, async (req) => ({ actor: currentActor(req) }));
            fastify.get('/pub', { preHandler: requireCapabilities('PUBLICADOR') }, async () => ({ ok: true }));
            fastify.get('/mod', { preHandler: requireCapabilities('APROBADOR', 'ADMINISTRADOR') }, async () => ({
              ok: true,
            }));
          },
        },
      ],
      verifyActorSession: async (userId) => {
        if (shouldThrow) {
          throw new Error('db connection lost');
        }
        return userId === 'u-ci08' && state ? { id: userId, ...state } : null;
      },
      dispose: async () => {},
    }));

    try {
      const validJwt = `Bearer ${sessionApp.jwt.sign({
        id: 'u-ci08',
        role: 'ESTUDIANTE',
        affiliation: 'ESTUDIANTE',
        permissions: [],
        tokenVersion: 2,
      })}`;
      const missingVersionJwt = `Bearer ${sessionApp.jwt.sign({ id: 'u-ci08', role: 'DOCENTE' })}`;

      // Valid session: hydrates affiliation and live capabilities from verifier and evaluates capabilities.
      const meRes = await sessionApp.inject({ method: 'GET', url: '/session/me', headers: { authorization: validJwt } });
      expect(meRes.statusCode).toBe(200);
      expect(meRes.json().actor).toMatchObject({
        id: 'u-ci08',
        affiliation: 'PERSONAL',
        permissions: ['PUBLICADOR'],
        role: 'DOCENTE',
        tokenVersion: 2,
      });
      expect(
        (await sessionApp.inject({ method: 'GET', url: '/session/pub', headers: { authorization: validJwt } }))
          .statusCode,
      ).toBe(200);
      expect(
        (await sessionApp.inject({ method: 'GET', url: '/session/mod', headers: { authorization: validJwt } }))
          .statusCode,
      ).toBe(403);

      // Token without tokenVersion when verifyActorSession is active -> 401 fail-closed.
      expect(
        (await sessionApp.inject({ method: 'GET', url: '/session/me', headers: { authorization: missingVersionJwt } }))
          .statusCode,
      ).toBe(401);

      // Immediate revocation upon tokenVersion change (e.g. removing APROBADOR/ADMINISTRADOR) -> 401.
      state = { isActive: true, tokenVersion: 3, affiliation: 'PERSONAL', permissions: [] };
      expect(
        (await sessionApp.inject({ method: 'GET', url: '/session/me', headers: { authorization: validJwt } }))
          .statusCode,
      ).toBe(401);

      // Deactivated account -> immediate 401 even if tokenVersion matches.
      state = { isActive: false, tokenVersion: 2, affiliation: 'PERSONAL', permissions: ['ADMINISTRADOR'] };
      expect(
        (await sessionApp.inject({ method: 'GET', url: '/session/me', headers: { authorization: validJwt } }))
          .statusCode,
      ).toBe(401);

      // Missing user or transient error querying state -> fail-closed 401.
      state = null;
      expect(
        (await sessionApp.inject({ method: 'GET', url: '/session/me', headers: { authorization: validJwt } }))
          .statusCode,
      ).toBe(401);
      shouldThrow = true;
      expect(
        (await sessionApp.inject({ method: 'GET', url: '/session/me', headers: { authorization: validJwt } }))
          .statusCode,
      ).toBe(401);
    } finally {
      await sessionApp.close();
    }
  });

  it('identity helpers reject omitted actor, textual ID, or missing administrative capabilities', () => {
    for (const invalidActor of [
      undefined,
      null,
      'admin-raw-id',
      { id: ' ', permissions: ['ADMINISTRADOR'] },
      { id: 'u1' },
      { id: 'u1', permissions: [] },
      { id: 'u1', permissions: ['PUBLICADOR'] },
    ]) {
      expect(() => resolveAdminActorId(invalidActor as unknown as AuthorizedActor)).toThrow(ForbiddenException);
      expect(() =>
        assertHasCapability(invalidActor as unknown as AuthorizedActor, 'No autorizado', 'APROBADOR', 'ADMINISTRADOR'),
      ).toThrow(ForbiddenException);
    }

    expect(() =>
      resolveAdminActorId({ id: 'u1', permissions: ['APROBADOR'] }),
    ).toThrow(ForbiddenException);
    expect(resolveAdminActorId({ id: 'adm-ok', permissions: ['ADMINISTRADOR'] })).toBe('adm-ok');
  });

  describe('X-Request-Id no disruptivo (PR-4.1)', () => {
    it('generates UUIDv4 when header is absent, propagates safe values, sanitizes unsafe values, and leaves error JSON intact', async () => {
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

      const healthRes = await app.inject({ method: 'GET', url: '/health' });
      expect(healthRes.statusCode).toBe(200);
      expect(String(healthRes.headers['x-request-id'])).toMatch(uuidPattern);

      const propagated = await app.inject({
        method: 'GET',
        url: '/probe/public',
        headers: { 'x-request-id': 'fe-trace_2026.req-01' },
      });
      expect(propagated.statusCode).toBe(200);
      expect(propagated.headers['x-request-id']).toBe('fe-trace_2026.req-01');
      expect(propagated.json()).toEqual({ actor: null });

      // Unsafe value with spaces/invalid chars is discarded and replaced by UUIDv4
      const unsafe = await app.inject({
        method: 'GET',
        url: '/probe/query?n=bad',
        headers: { 'x-request-id': 'bad id with spaces!' },
      });
      expect(unsafe.statusCode).toBe(400);
      expect(String(unsafe.headers['x-request-id'])).toMatch(uuidPattern);
      // ErrorResponseDTO intact without mutations
      expect(Object.keys(unsafe.json()).sort()).toEqual(
        ['detalles', 'error', 'mensaje', 'path', 'status', 'timestamp'].sort(),
      );

      const notFound = await app.inject({
        method: 'GET',
        url: '/ruta-inexistente',
        headers: { 'x-request-id': 'trace-404' },
      });
      expect(notFound.statusCode).toBe(404);
      expect(notFound.headers['x-request-id']).toBe('trace-404');
      expect(notFound.json()).toMatchObject({ status: 404, error: 'Not Found' });
    });
  });
});

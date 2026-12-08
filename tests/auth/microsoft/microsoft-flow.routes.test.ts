import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { AuthMapper } from '../../../src/modules/auth/mappers/auth.mapper';
import { authHttpModule } from '../../../src/modules/auth/module';
import { MicrosoftAuthService, type MicrosoftAuthOptions } from '../../../src/modules/auth/microsoft/microsoft-auth.service';
import { HttpMicrosoftOidcClient } from '../../../src/modules/auth/microsoft/microsoft-oidc.client';
import { AuthServiceImpl } from '../../../src/modules/auth/services/impl/auth.service.impl';
import { AuthValidatorImpl } from '../../../src/modules/auth/validators/impl/auth.validator.impl';
import { buildUser, InMemoryRefreshTokenRepository, InMemoryUserRepository, MockPasswordHasher, silentLogger } from '../support/fixtures';
import { User } from '../../../src/modules/auth/models/domain/user';
import { SESSION_ABSOLUTE_MAX_MS } from '../../../src/modules/auth/models/domain/session-policy';
import { CLIENT_ID, FakeIdentityServer, OTHER_TENANT, TENANT } from './support/identity-server';

const CONSENT_VERSION = '2026-1';
const REDIRECT = 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

/** Cookies de una respuesta, listas para mandarlas en la siguiente petición (como las devuelve el navegador). */
const cookieHeader = (res: LightMyRequestResponse): string => {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list
    .map((line) => line.split(';')[0])
    .filter((pair) => !pair.endsWith('='))
    .join('; ');
};

const setCookies = (res: LightMyRequestResponse): string[] => {
  const raw = res.headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
};

describe('Acceso con Microsoft (rutas completas, contra un servidor de identidad simulado)', () => {
  const identity = new FakeIdentityServer();
  let app: FastifyInstance;
  let users: InMemoryUserRepository;
  let refreshTokens: InMemoryRefreshTokenRepository;

  const startApp = async (
    options: Partial<MicrosoftAuthOptions> = {},
    { configured = true, rateLimits }: { configured?: boolean; rateLimits?: AppConfig['rateLimits'] } = {},
  ) => {
    users = new InMemoryUserRepository();
    refreshTokens = new InMemoryRefreshTokenRepository();
    const authService = new AuthServiceImpl(
      users,
      new AuthValidatorImpl(users),
      new MockPasswordHasher(),
      silentLogger,
      refreshTokens,
      { now: options.now, refreshWindowMs: options.refreshWindowMs },
    );
    const microsoftService = configured
      ? new MicrosoftAuthService(
          new HttpMicrosoftOidcClient({
            clientId: CLIENT_ID,
            clientSecret: 'secreto',
            redirectUri: REDIRECT,
            allowedTenants: [TENANT],
            authorityUrl: identity.baseUrl,
          }),
          users,
          refreshTokens,
          silentLogger,
          { allowedTenants: [TENANT], dataConsentVersion: CONSENT_VERSION, ...options },
        )
      : null;
    app = await buildApp({ ...config, rateLimits }, () => ({
      modules: [authHttpModule({ authService, authMapper: new AuthMapper(CONSENT_VERSION), microsoftService })],
      verifyActorSession: (userId) => users.findSessionStateById(userId),
      dispose: async () => {},
    }));
  };

  /** Paso 1: la persona toca «Iniciar sesión con Microsoft». */
  const begin = async (volver?: string) => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/microsoft${volver !== undefined ? `?volver=${encodeURIComponent(volver)}` : ''}`,
    });
    const location = res.headers.location ? new URL(String(res.headers.location)) : null;
    return {
      res,
      location,
      state: location?.searchParams.get('state') ?? '',
      nonce: location?.searchParams.get('nonce') ?? '',
      cookies: cookieHeader(res),
    };
  };

  /** Paso 2: Microsoft devuelve a la persona con un código y se firma el token con el nonce de ese intento. */
  const comeBack = async (
    flow: Awaited<ReturnType<typeof begin>>,
    claims: Record<string, unknown> = {},
    extra: { state?: string; query?: string; cookies?: string } = {},
  ) => {
    identity.tokenBehavior = { idToken: await identity.idToken({ nonce: flow.nonce, ...claims }) };
    const query = extra.query ?? `code=codigo-1&state=${encodeURIComponent(extra.state ?? flow.state)}`;
    return app.inject({
      method: 'GET',
      url: `/api/v1/auth/microsoft/callback?${query}`,
      headers: { cookie: extra.cookies ?? flow.cookies },
    });
  };

  const errorOf = (res: LightMyRequestResponse) => new URL(String(res.headers.location), 'http://x').searchParams.get('error');

  beforeAll(() => identity.start());
  afterAll(() => identity.stop());
  beforeEach(async () => {
    identity.jwksStatus = 200;
    identity.jwksDelayMs = 0;
    identity.jwksBodyDelayMs = 0;
    identity.tokenDelayMs = 0;
    identity.tokenBodyDelayMs = 0;
    identity.tokenRequests.length = 0;
    await startApp();
  });
  afterEach(async () => {
    await app.close();
  });

  describe('GET /auth/microsoft (inicio)', () => {
    it('manda a Microsoft con PKCE, state y nonce, y guarda el intento en una cookie firmada solo del flujo', async () => {
      const { res, location, cookies } = await begin('/eventos/abc');

      expect(res.statusCode).toBe(302);
      expect(location?.origin).toBe(identity.baseUrl);
      expect(location?.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
      expect(location?.searchParams.get('code_challenge_method')).toBe('S256');
      expect(location?.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const cookie = setCookies(res).find((c) => c.startsWith('ms_flow='));
      expect(cookie).toBeDefined();
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Lax/i);
      expect(cookie).toMatch(/Path=\/api\/v1\/auth\/microsoft/);
      expect(cookies).toContain('ms_flow=');
      // El verificador PKCE nunca viaja a Microsoft ni a la dirección: solo vive dentro de la cookie.
      expect(String(res.headers.location)).not.toMatch(/code_verifier/);
    });

    it('cada intento usa state, nonce y desafío distintos', async () => {
      const a = await begin();
      const b = await begin();
      expect(a.state).not.toBe(b.state);
      expect(a.nonce).not.toBe(b.nonce);
      expect(a.location?.searchParams.get('code_challenge')).not.toBe(b.location?.searchParams.get('code_challenge'));
    });

    it.each([['https://sitio-malicioso.com'], ['//sitio-malicioso.com'], ['/\\sitio-malicioso.com'], ['javascript:alert(1)']])(
      'ignora un destino de regreso externo o raro (%s): la persona vuelve al inicio',
      async (volver) => {
        const flow = await begin(volver);
        identity.tokenBehavior = { idToken: await identity.idToken({ nonce: flow.nonce }) };
        await users.create(buildUser({ id: 'u-ana', email: 'ana.perez@mail.escuelaing.edu.co', microsoftOid: 'oid-ana', passwordHash: null }));

        const res = await comeBack(flow);
        expect(res.statusCode).toBe(302);
        expect(res.headers.location).toBe('/');
      },
    );

    it('sin configuración de Microsoft lleva a /login con el aviso de servicio, sin fallar', async () => {
      await app.close();
      await startApp({}, { configured: false });

      const res = await app.inject({ method: 'GET', url: '/api/v1/auth/microsoft' });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/login?error=servicio');
    });
  });

  describe('GET /auth/microsoft/callback (regreso de Microsoft)', () => {
    it('una persona que ya existe entra: sesión, regreso a donde estaba y último ingreso actualizado', async () => {
      await users.create(buildUser({ id: 'u-ana', email: 'ana.perez@mail.escuelaing.edu.co', microsoftOid: 'oid-ana', passwordHash: null }));
      const flow = await begin('/eventos/abc');

      const res = await comeBack(flow);

      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/eventos/abc');
      const cookies = setCookies(res);
      const refresh = cookies.find((c) => c.startsWith('refreshToken='));
      expect(refresh).toMatch(/HttpOnly/i);
      expect(refresh).toMatch(/Path=\/api\/v1\/auth/);
      expect(refresh).toContain('Max-Age=86400');
      expect(refreshTokens.tokens.size).toBe(1);
      const storedSession = [...refreshTokens.tokens.values()][0];
      expect(storedSession.absoluteExpiresAt.getTime() - storedSession.sessionStartedAt.getTime()).toBe(
        SESSION_ABSOLUTE_MAX_MS,
      );
      expect((await users.findById('u-ana'))?.lastLoginAt).toBeInstanceOf(Date);
      expect(users.auditLogs.map((l) => l.action)).toContain('MICROSOFT_LOGIN');
      // El intento se usa una sola vez: la cookie del flujo se borra.
      expect(cookies.find((c) => c.startsWith('ms_flow='))).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/);
    });

    it('envía el verificador PKCE y el secreto a Microsoft, y no guarda ningún token suyo', async () => {
      await users.create(buildUser({ id: 'u-ana', email: 'ana.perez@mail.escuelaing.edu.co', microsoftOid: 'oid-ana', passwordHash: null }));
      const flow = await begin();

      await comeBack(flow);

      const sent = identity.tokenRequests[0];
      expect(sent.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{64}$/);
      expect(sent.get('client_secret')).toBe('secreto');
      const stored = JSON.stringify([...users.users.values()]);
      expect(stored).not.toMatch(/id_token|access_token|eyJ/);
    });

    it('una cuenta creada antes con contraseña se vincula por correo al entrar con Microsoft', async () => {
      await users.create(buildUser({ id: 'u-old', email: 'ana.perez@mail.escuelaing.edu.co', microsoftOid: null }));
      const res = await comeBack(await begin());

      expect(res.headers.location).toBe('/');
      const linked = await users.findById('u-old');
      expect(linked?.microsoftOid).toBe('oid-ana');
      expect(linked?.microsoftTenantId).toBe(TENANT);
    });

    it('una persona nueva va a /bienvenida con una sesión pendiente: todavía no se crea ningún perfil', async () => {
      const res = await comeBack(await begin('/eventos/abc'));

      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/bienvenida?volver=%2Feventos%2Fabc');
      const cookies = setCookies(res);
      expect(cookies.find((c) => c.startsWith('ms_pending='))).toMatch(/HttpOnly/i);
      expect(cookies.find((c) => c.startsWith('refreshToken='))).toBeUndefined();
      expect(users.users.size).toBe(0);
      expect(refreshTokens.tokens.size).toBe(0);
    });

    describe('rechazos', () => {
      it('una cuenta de otro dominio (por ejemplo gmail) va a /login?error=dominio', async () => {
        const res = await comeBack(await begin(), { email: 'persona@gmail.com' });
        expect(res.headers.location).toBe('/login?error=dominio');
        expect(users.users.size).toBe(0);
      });

      it('un dominio parecido pero distinto tampoco entra (mail.escuelaing.edu.co.malo.com)', async () => {
        const res = await comeBack(await begin(), { email: 'ana@mail.escuelaing.edu.co.malo.com' });
        expect(errorOf(res)).toBe('dominio');
      });

      it('un tenant que no es de la Escuela, aunque el correo lo parezca, va a /login?error=dominio', async () => {
        const res = await comeBack(await begin(), { tid: OTHER_TENANT });
        expect(res.headers.location).toBe('/login?error=dominio');
        expect(users.users.size).toBe(0);
      });

      it('si la persona cancela en Microsoft va a /login?error=cancelado', async () => {
        const flow = await begin();
        const res = await comeBack(flow, {}, { query: `error=access_denied&state=${flow.state}` });
        expect(res.headers.location).toBe('/login?error=cancelado');
      });

      it('cualquier otro error de Microsoft es un aviso de servicio', async () => {
        const flow = await begin();
        const res = await comeBack(flow, {}, { query: `error=server_error&state=${flow.state}` });
        expect(res.headers.location).toBe('/login?error=servicio');
      });

      it('sin la cookie del flujo (venció o es de otro navegador) va a /login?error=expirado', async () => {
        const flow = await begin();
        const res = await comeBack(flow, {}, { cookies: '' });
        expect(res.headers.location).toBe('/login?error=expirado');
      });

      it('con un state que no es el de este intento va a /login?error=expirado y nunca llama a Microsoft', async () => {
        const flow = await begin();
        identity.tokenRequests.length = 0;
        const res = await comeBack(flow, {}, { state: 'state-de-otro-intento-0000000000000000000000' });
        expect(res.headers.location).toBe('/login?error=expirado');
        expect(identity.tokenRequests).toHaveLength(0);
      });

      it('una cookie del flujo alterada se ignora', async () => {
        const flow = await begin();
        const tampered = flow.cookies.replace(/ms_flow=([^;]{5})/, 'ms_flow=AAAAA');
        const res = await comeBack(flow, {}, { cookies: tampered });
        expect(res.headers.location).toBe('/login?error=expirado');
      });

      it('un token con otro nonce (reutilizado de otro intento) va a /login?error=expirado', async () => {
        const res = await comeBack(await begin(), { nonce: 'nonce-de-otro-intento' });
        expect(res.headers.location).toBe('/login?error=expirado');
        expect(users.users.size).toBe(0);
      });

      it('un token con firma falsa va a /login?error=expirado', async () => {
        const flow = await begin();
        const forged = (await identity.idToken({ nonce: flow.nonce })).replace(/\.[^.]+$/, '.firmafalsa');
        identity.tokenBehavior = { idToken: forged };
        const res = await app.inject({
          method: 'GET',
          url: `/api/v1/auth/microsoft/callback?code=c&state=${flow.state}`,
          headers: { cookie: flow.cookies },
        });
        expect(res.headers.location).toBe('/login?error=expirado');
      });

      it('un código ya usado (Microsoft lo rechaza) va a /login?error=expirado', async () => {
        const flow = await begin();
        identity.tokenBehavior = { status: 400 };
        const res = await app.inject({
          method: 'GET',
          url: `/api/v1/auth/microsoft/callback?code=ya-usado&state=${flow.state}`,
          headers: { cookie: flow.cookies },
        });
        expect(res.headers.location).toBe('/login?error=expirado');
      });

      it('si Microsoft no responde va a /login?error=servicio', async () => {
        const flow = await begin();
        identity.tokenBehavior = { status: 503 };
        const res = await app.inject({
          method: 'GET',
          url: `/api/v1/auth/microsoft/callback?code=c&state=${flow.state}`,
          headers: { cookie: flow.cookies },
        });
        expect(res.headers.location).toBe('/login?error=servicio');
      });

      it('si Microsoft supera el timeout OIDC redirige de forma controlada a /login?error=servicio sin bloquear el runtime', async () => {
        const flow = await begin();
        identity.tokenDelayMs = 6_000;
        const start = performance.now();
        const res = await app.inject({
          method: 'GET',
          url: `/api/v1/auth/microsoft/callback?code=slow&state=${flow.state}`,
          headers: { cookie: flow.cookies },
        });
        expect(res.statusCode).toBe(302);
        expect(res.headers.location).toBe('/login?error=servicio');
        expect(performance.now() - start).toBeLessThan(5_800);
      });

      it('una cuenta desactivada va a /login?error=desactivada, sin sesión, y queda en la auditoría', async () => {
        await users.create(
          buildUser({ id: 'u-off', email: 'ana.perez@mail.escuelaing.edu.co', microsoftOid: 'oid-ana', passwordHash: null, isActive: false }),
        );
        const res = await comeBack(await begin());

        expect(res.headers.location).toBe('/login?error=desactivada');
        expect(setCookies(res).find((c) => c.startsWith('refreshToken='))).toBeUndefined();
        expect(users.auditLogs.map((l) => l.action)).toContain('MICROSOFT_LOGIN_BLOCKED');
      });

      it('un correo ya vinculado a otra cuenta de Microsoft no se le cede a quien llega ahora', async () => {
        await users.create(
          buildUser({ id: 'u-otra', email: 'ana.perez@mail.escuelaing.edu.co', microsoftOid: 'oid-de-otra-persona', passwordHash: null }),
        );
        const res = await comeBack(await begin());
        expect(res.headers.location).toBe('/login?error=desactivada');
        expect((await users.findById('u-otra'))?.microsoftOid).toBe('oid-de-otra-persona');
      });
    });
  });

  describe('POST /auth/microsoft/aceptar (primer ingreso)', () => {
    const accept = (cookies: string, body: Record<string, unknown> = { aceptacion: true, version: CONSENT_VERSION }) =>
      app.inject({ method: 'POST', url: '/api/v1/auth/microsoft/aceptar', headers: { cookie: cookies }, payload: body });

    /** Recorre el flujo hasta la bienvenida y devuelve las cookies de la sesión pendiente. */
    const toWelcome = async (claims: Record<string, unknown> = {}, volver = '/eventos/abc') => {
      const res = await comeBack(await begin(volver), claims);
      expect(res.headers.location).toMatch(/^\/bienvenida/);
      return cookieHeader(res);
    };

    it('con la aceptación expresa crea el perfil, registra versión y fecha del texto y abre la sesión', async () => {
      const cookies = await toWelcome();
      const res = await accept(cookies);

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.token).toEqual(expect.any(String));
      expect(body.user).toMatchObject({
        email: 'ana.perez@mail.escuelaing.edu.co',
        affiliation: 'ESTUDIANTE',
        permissions: [],
        role: 'ESTUDIANTE',
        isAuthorizedOrganizer: false,
      });
      expect(body.volver).toBe('/eventos/abc');

      const created = [...users.users.values()][0];
      expect(created.passwordHash).toBeNull();
      expect(created.microsoftOid).toBe('oid-ana');
      expect(created.microsoftTenantId).toBe(TENANT);
      expect(created.profile?.dataConsentVersion).toBe(CONSENT_VERSION);
      expect(created.profile?.dataConsentAt).toBeInstanceOf(Date);
      expect(created.profile?.fullName).toBe('Ana Pérez');
      expect(created.isEmailVerified).toBe(true);

      const cookiesOut = setCookies(res);
      const refreshOut = cookiesOut.find((c) => c.startsWith('refreshToken='));
      expect(refreshOut).toMatch(/HttpOnly/i);
      expect(refreshOut).toContain('Max-Age=86400');
      expect(refreshTokens.tokens.size).toBe(1);
      expect(users.auditLogs.map((l) => l.action)).toEqual(expect.arrayContaining(['MICROSOFT_USER_CREATED', 'MICROSOFT_LOGIN']));
    });

    it('un doble envío no duplica el perfil', async () => {
      const cookies = await toWelcome();
      const first = await accept(cookies);
      const second = await accept(cookies);

      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(users.users.size).toBe(1);
    });

    it('sin aceptar no se crea nada (409)', async () => {
      const res = await accept(await toWelcome(), { aceptacion: false, version: CONSENT_VERSION });
      expect(res.statusCode).toBe(409);
      expect(users.users.size).toBe(0);
    });

    it('si la persona aceptó una versión vieja del texto, se le pide leerlo de nuevo (409)', async () => {
      const res = await accept(await toWelcome(), { aceptacion: true, version: '2025-0' });
      expect(res.statusCode).toBe(409);
      expect(users.users.size).toBe(0);
    });

    it('sin la sesión de bienvenida, o con una alterada, responde 401', async () => {
      expect((await accept('')).statusCode).toBe(401);
      const tampered = (await toWelcome()).replace(/ms_pending=([^;]{5})/, 'ms_pending=AAAAA');
      expect((await accept(tampered)).statusCode).toBe(401);
      expect(users.users.size).toBe(0);
    });

    it('la cookie del flujo no sirve como sesión de bienvenida', async () => {
      const flow = await begin();
      const asPending = flow.cookies.replace('ms_flow=', 'ms_pending=');
      expect((await accept(asPending)).statusCode).toBe(401);
    });

    it('rechaza campos de más y aceptaciones que no son booleanas (400)', async () => {
      const cookies = await toWelcome();
      expect((await accept(cookies, { aceptacion: 'si', version: CONSENT_VERSION })).statusCode).toBe(400);
      expect((await accept(cookies, { aceptacion: true, version: CONSENT_VERSION, role: 'ADMIN' })).statusCode).toBe(400);
    });

    it('el rol sale solo del dominio y de las listas: nada del cuerpo lo cambia', async () => {
      const res = await accept(await toWelcome(), { aceptacion: true, version: CONSENT_VERSION, volver: 'https://sitio-malicioso.com' });
      expect(res.statusCode).toBe(200);
      expect(res.json().user.role).toBe('ESTUDIANTE');
      expect(res.json().volver).toBe('/');
    });

    it('acota la cookie refreshToken en /callback, /aceptar y /refresh al remanente de las 24h absolutas', async () => {
      const t0 = new Date('2026-12-07T08:00:00.000Z');
      let currentTime = t0;
      await app.close();
      await startApp({ now: () => currentTime, refreshWindowMs: 12 * 60 * 60 * 1000 });

      // 1. /aceptar (first-time Microsoft user) issues cookie <= 86400 bounded by refreshWindowMs (43200s = 12h)
      const acceptRes = await accept(await toWelcome({}, '/eventos/1'));
      expect(acceptRes.statusCode).toBe(200);
      const acceptRefreshCookie = setCookies(acceptRes).find((c) => c.startsWith('refreshToken='));
      expect(acceptRefreshCookie).toContain('Max-Age=43200');
      const acceptRefreshPair = cookieHeader(acceptRes);

      // 2. Refresh at +10h succeeds inside sliding window (12h) and extends to +22h
      currentTime = new Date(t0.getTime() + 10 * 60 * 60 * 1000);
      const refreshAccept1 = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        headers: { cookie: acceptRefreshPair },
        payload: {},
      });
      expect(refreshAccept1.statusCode).toBe(200);
      expect(setCookies(refreshAccept1).find((c) => c.startsWith('refreshToken='))).toContain('Max-Age=43200');

      // 3. Refresh at +20h clamps next expiration to +24h (4h remaining = 14400s) instead of +32h
      currentTime = new Date(t0.getTime() + 20 * 60 * 60 * 1000);
      const refreshAccept2 = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: refreshAccept1.json().refreshToken },
      });
      expect(refreshAccept2.statusCode).toBe(200);
      expect(setCookies(refreshAccept2).find((c) => c.startsWith('refreshToken='))).toContain('Max-Age=14400');

      // 4. Refresh at +23h 45m clamps Max-Age to remaining 900s instead of issuing another 12h/24h window
      currentTime = new Date(t0.getTime() + (23 * 60 + 45) * 60 * 1000);
      const refreshAccept3 = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: refreshAccept2.json().refreshToken },
      });
      expect(refreshAccept3.statusCode).toBe(200);
      expect(setCookies(refreshAccept3).find((c) => c.startsWith('refreshToken='))).toContain('Max-Age=900');

      // 5. Exact 24h boundary (now === absoluteExpiresAt) rejects refresh with 401
      currentTime = new Date(t0.getTime() + 24 * 60 * 60 * 1000);
      const expiredAcceptRefresh = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: refreshAccept3.json().refreshToken },
      });
      expect(expiredAcceptRefresh.statusCode).toBe(401);

      // 6. Existing user via /callback starts a new 24h session (capped <= 86400) and obeys its own 24h limit
      const t1 = new Date('2026-12-08T09:00:00.000Z');
      currentTime = t1;
      const callbackRes = await comeBack(await begin('/eventos/2'));
      expect(callbackRes.statusCode).toBe(302);
      const callbackRefreshCookie = setCookies(callbackRes).find((c) => c.startsWith('refreshToken='));
      expect(callbackRefreshCookie).toContain('Max-Age=43200');
      const callbackCookiePair = cookieHeader(callbackRes);

      currentTime = new Date(t1.getTime() + 11 * 60 * 60 * 1000);
      const refreshCallback1 = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        headers: { cookie: callbackCookiePair },
        payload: {},
      });
      expect(refreshCallback1.statusCode).toBe(200);
      expect(setCookies(refreshCallback1).find((c) => c.startsWith('refreshToken='))).toContain('Max-Age=43200');

      currentTime = new Date(t1.getTime() + (22 * 60 + 50) * 60 * 1000);
      const refreshCallback2 = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: refreshCallback1.json().refreshToken },
      });
      expect(refreshCallback2.statusCode).toBe(200);
      expect(setCookies(refreshCallback2).find((c) => c.startsWith('refreshToken='))).toContain('Max-Age=4200');
    });
  });

  describe('afiliación por dominio, BOOTSTRAP_ADMIN_EMAILS único inicial y capacidades persistidas (PR-1.4)', () => {
    const loginAs = async (email: string, oid: string) => {
      const welcome = await comeBack(await begin(), { email, oid });
      expect(welcome.headers.location).toMatch(/^\/bienvenida/);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/microsoft/aceptar',
        headers: { cookie: cookieHeader(welcome) },
        payload: { aceptacion: true, version: CONSENT_VERSION },
      });
      return res.json() as {
        token: string;
        user: {
          id: string;
          affiliation: string;
          permissions: string[];
          role: string;
          isAuthorizedOrganizer: boolean;
        };
      };
    };

    beforeEach(async () => {
      await app.close();
      await startApp({
        bootstrapAdminEmails: ['admin.bootstrap@escuelaing.edu.co', 'segundo.bootstrap@escuelaing.edu.co'],
      });
    });

    it('estudiante y personal entran con afiliación derivada del dominio y sin capacidades privilegiadas', async () => {
      const student = await loginAs('estudiante@mail.escuelaing.edu.co', 'o1');
      expect(student.user).toMatchObject({
        affiliation: 'ESTUDIANTE',
        permissions: [],
        role: 'ESTUDIANTE',
        isAuthorizedOrganizer: false,
      });

      const staff = await loginAs('profe@escuelaing.edu.co', 'o2');
      expect(staff.user).toMatchObject({
        affiliation: 'PERSONAL',
        permissions: [],
        role: 'DOCENTE',
        isAuthorizedOrganizer: false,
      });
    });

    it('BOOTSTRAP_ADMIN_EMAILS promueve al primer admin cuando hay 0 administradores activos y no vuelve a elevar posteriores', async () => {
      const firstAdmin = await loginAs('Admin.Bootstrap@Escuelaing.edu.co', 'o3');
      expect(firstAdmin.user).toMatchObject({
        affiliation: 'PERSONAL',
        permissions: ['PUBLICADOR', 'APROBADOR', 'ADMINISTRADOR'],
        role: 'ADMIN',
        isAuthorizedOrganizer: true,
      });

      // Con un ADMINISTRADOR activo en BD, otro correo en BOOTSTRAP_ADMIN_EMAILS NO recibe elevación automática.
      const secondCandidate = await loginAs('segundo.bootstrap@escuelaing.edu.co', 'o4');
      expect(secondCandidate.user).toMatchObject({
        affiliation: 'PERSONAL',
        permissions: [],
        role: 'DOCENTE',
        isAuthorizedOrganizer: false,
      });
    });

    it('permite solo un bootstrap administrativo bajo ingresos concurrentes con 0 administradores activos', async () => {
      const welcomeA = await comeBack(await begin(), { email: 'admin.bootstrap@escuelaing.edu.co', oid: 'o-race-1' });
      const welcomeB = await comeBack(await begin(), { email: 'segundo.bootstrap@escuelaing.edu.co', oid: 'o-race-2' });

      const [resA, resB] = await Promise.all([
        app.inject({
          method: 'POST',
          url: '/api/v1/auth/microsoft/aceptar',
          headers: { cookie: cookieHeader(welcomeA) },
          payload: { aceptacion: true, version: CONSENT_VERSION },
        }),
        app.inject({
          method: 'POST',
          url: '/api/v1/auth/microsoft/aceptar',
          headers: { cookie: cookieHeader(welcomeB) },
          payload: { aceptacion: true, version: CONSENT_VERSION },
        }),
      ]);

      const adminsCreated = [resA.json().user, resB.json().user].filter((user) =>
        user.permissions.includes('ADMINISTRADOR'),
      );
      expect(adminsCreated).toHaveLength(1);
    });

    it('conserva las capacidades persistidas en BD en siguientes ingresos aunque cambie BOOTSTRAP_ADMIN_EMAILS', async () => {
      await users.create(
        buildUser({
          id: 'u-persisted-mod',
          email: 'moderador.db@escuelaing.edu.co',
          microsoftOid: 'o-db-1',
          passwordHash: null,
          isEmailVerified: true,
          affiliation: 'PERSONAL',
          capabilities: ['APROBADOR'],
        }),
      );

      await app.close();
      await startApp({ bootstrapAdminEmails: [] });
      await users.create(
        buildUser({
          id: 'u-persisted-mod',
          email: 'moderador.db@escuelaing.edu.co',
          microsoftOid: 'o-db-1',
          passwordHash: null,
          isEmailVerified: true,
          affiliation: 'PERSONAL',
          capabilities: ['APROBADOR'],
        }),
      );

      const flow = await begin();
      const res = await comeBack(flow, { email: 'moderador.db@escuelaing.edu.co', oid: 'o-db-1' });
      expect(res.headers.location).toBe('/');
      const after = await users.findById('u-persisted-mod');
      expect(after?.affiliation).toBe('PERSONAL');
      expect(after?.capabilities).toEqual(['APROBADOR']);
      expect(after?.role).toBe('MODERADOR');
      expect(after?.isAuthorizedOrganizer).toBe(true);
    });

    it('rechaza inmediatamente el JWT emitido si se incrementa tokenVersion al revocar capacidades críticas (CI-08)', async () => {
      const adminSession = await loginAs('admin.bootstrap@escuelaing.edu.co', 'o-ci08-ms');
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/auth/me',
            headers: { authorization: `Bearer ${adminSession.token}` },
          })
        ).statusCode,
      ).toBe(200);

      const stored = await users.findById(adminSession.user.id);
      await users.update(
        new User({
          ...stored!,
          capabilities: [],
          tokenVersion: stored!.tokenVersion + 1,
        }),
      );

      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/auth/me',
            headers: { authorization: `Bearer ${adminSession.token}` },
          })
        ).statusCode,
      ).toBe(401);
    });

    it('rechaza ingreso sin evidencia positiva de verificación (xms_edov y email_verified ausentes o falsos) y acepta señales positivas reales', async () => {
      // Atributos ausentes -> nunca considera el correo verificado ni deriva afiliación PERSONAL
      const missingClaimsRes = await comeBack(await begin(), {
        email: 'profe.sinverif@escuelaing.edu.co',
        oid: 'o-unverif-1',
        xms_edov: undefined,
        email_verified: undefined,
      });
      expect(missingClaimsRes.headers.location).toBe('/login?error=dominio');
      expect(cookieHeader(missingClaimsRes)).not.toContain('ms_pending=');
      expect(setCookies(missingClaimsRes).find((c) => c.startsWith('ms_pending='))).toContain('Max-Age=0');
      expect(await users.findByEmail('profe.sinverif@escuelaing.edu.co')).toBeNull();

      // xms_edov explícitamente false -> token rechazado (/login?error=expirado)
      const falseEdovRes = await comeBack(await begin(), {
        email: 'profe.false@escuelaing.edu.co',
        oid: 'o-false-1',
        xms_edov: false,
      });
      expect(falseEdovRes.headers.location).toBe('/login?error=expirado');
      expect(await users.findByEmail('profe.false@escuelaing.edu.co')).toBeNull();

      // Señal positiva Entra ID (xms_edov: true, email_verified ausente) -> permite ingreso con afiliación PERSONAL
      const welcomeEntra = await comeBack(await begin(), {
        email: 'profe.entra@escuelaing.edu.co',
        oid: 'o-entra-ok',
        xms_edov: true,
        email_verified: undefined,
      });
      expect(welcomeEntra.headers.location).toMatch(/^\/bienvenida/);
      const acceptEntra = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/microsoft/aceptar',
        headers: { cookie: cookieHeader(welcomeEntra) },
        payload: { aceptacion: true, version: CONSENT_VERSION },
      });
      expect(acceptEntra.statusCode).toBe(200);
      expect(acceptEntra.json().user).toMatchObject({
        affiliation: 'PERSONAL',
        permissions: [],
        role: 'DOCENTE',
      });

      // Señal positiva OIDC (email_verified: true, xms_edov ausente) -> permite ingreso con afiliación PERSONAL
      const welcomeOidc = await comeBack(await begin(), {
        email: 'profe.oidc@escuelaing.edu.co',
        oid: 'o-oidc-ok',
        email_verified: true,
        xms_edov: undefined,
      });
      expect(welcomeOidc.headers.location).toMatch(/^\/bienvenida/);
      const acceptOidc = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/microsoft/aceptar',
        headers: { cookie: cookieHeader(welcomeOidc) },
        payload: { aceptacion: true, version: CONSENT_VERSION },
      });
      expect(acceptOidc.statusCode).toBe(200);
      expect(acceptOidc.json().user).toMatchObject({
        affiliation: 'PERSONAL',
        permissions: [],
        role: 'DOCENTE',
      });
    });
  });

  describe('límite de intentos', () => {
    it('responde 429 con Retry-After al pasar el límite de la ruta de inicio', async () => {
      await app.close();
      await startApp({}, { rateLimits: { auth: { max: 3, windowSeconds: 60 } } });

      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        statuses.push((await app.inject({ method: 'GET', url: '/api/v1/auth/microsoft' })).statusCode);
      }
      expect(statuses).toEqual([302, 302, 302, 429]);
    });
  });
});

import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HttpMicrosoftOidcClient,
  MAX_OIDC_REQUEST_TIMEOUT_MS,
} from '../../../src/modules/auth/microsoft/microsoft-oidc.client';
import { MicrosoftOidcError } from '../../../src/modules/auth/microsoft/microsoft.types';
import { CLIENT_ID, FakeIdentityServer, OTHER_TENANT, TENANT } from './support/identity-server';

const REDIRECT = 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback';
const NONCE = 'nonce-esperado';

describe('cliente de Microsoft Entra ID (contra un servidor de identidad simulado)', () => {
  const server = new FakeIdentityServer();
  let client: HttpMicrosoftOidcClient;

  const build = (allowedTenants = [TENANT], authorityUrl = server.baseUrl) =>
    new HttpMicrosoftOidcClient({
      clientId: CLIENT_ID,
      clientSecret: 'secreto-de-cliente',
      redirectUri: REDIRECT,
      allowedTenants,
      authorityUrl,
    });

  const exchange = (idToken: string | false, status = 200) => {
    server.tokenBehavior = { idToken, status };
    return client.exchangeAndVerify({ code: 'codigo-1', codeVerifier: 'verificador-1', nonce: NONCE });
  };

  const reasonOf = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MicrosoftOidcError);
    return (error as MicrosoftOidcError).reason;
  };

  beforeAll(() => server.start());
  afterAll(() => server.stop());
  beforeEach(() => {
    server.jwksStatus = 200;
    server.jwksDelayMs = 0;
    server.jwksBodyDelayMs = 0;
    server.tokenDelayMs = 0;
    server.tokenBodyDelayMs = 0;
    server.tokenRequests.length = 0;
    client = build();
  });

  describe('dirección de autorización', () => {
    it('pide código con PKCE S256, state, nonce y los permisos mínimos', () => {
      const url = new URL(client.buildAuthorizationUrl({ state: 'st', nonce: 'no', codeChallenge: 'cc' }));
      expect(url.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        client_id: CLIENT_ID,
        response_type: 'code',
        redirect_uri: REDIRECT,
        response_mode: 'query',
        scope: 'openid profile email',
        state: 'st',
        nonce: 'no',
        code_challenge: 'cc',
        code_challenge_method: 'S256',
        prompt: 'select_account',
      });
    });

    it('con varios tenants permitidos usa «organizations»; con uno solo, lo limita a ese', () => {
      const many = build([TENANT, OTHER_TENANT]);
      expect(new URL(many.buildAuthorizationUrl({ state: 's', nonce: 'n', codeChallenge: 'c' })).pathname).toBe(
        '/organizations/oauth2/v2.0/authorize',
      );
    });
  });

  describe('intercambio del código y validación del token', () => {
    it('devuelve la identidad verificada y envía el verificador PKCE y el secreto a Microsoft', async () => {
      const identity = await exchange(await server.idToken());

      expect(identity).toEqual({
        oid: 'oid-ana',
        tenantId: TENANT,
        email: 'ana.perez@mail.escuelaing.edu.co',
        emailVerified: true,
        fullName: 'Ana Pérez',
      });
      const sent = server.tokenRequests[0];
      expect(Object.fromEntries(sent)).toMatchObject({
        grant_type: 'authorization_code',
        code: 'codigo-1',
        code_verifier: 'verificador-1',
        client_id: CLIENT_ID,
        client_secret: 'secreto-de-cliente',
        redirect_uri: REDIRECT,
      });
    });

    it('si el token no trae «email», usa «preferred_username» sin asumir xms_edov como verificación de correo', async () => {
      const withoutEmail = await exchange(
        await server.idToken({ email: undefined, preferred_username: 'Profe@escuelaing.edu.co', name: undefined }),
      );
      expect(withoutEmail.email).toBe('profe@escuelaing.edu.co');
      expect(withoutEmail.fullName).toBe('Profe');
      expect(withoutEmail.emailVerified).toBe(false);

      const withVerifiedClaim = await exchange(
        await server.idToken({
          email: undefined,
          preferred_username: 'Profe@escuelaing.edu.co',
          email_verified: true,
          xms_edov: undefined,
          name: undefined,
        }),
      );
      expect(withVerifiedClaim.email).toBe('profe@escuelaing.edu.co');
      expect(withVerifiedClaim.emailVerified).toBe(true);
    });

    it('rechaza un nonce que no es el del inicio de sesión (token reutilizado)', async () => {
      expect(await reasonOf(exchange(await server.idToken({ nonce: 'otro-nonce' })))).toBe('invalid');
    });

    it('rechaza un token para otra aplicación (audiencia)', async () => {
      expect(await reasonOf(exchange(await server.idToken({}, { audience: 'otra-aplicacion' })))).toBe('invalid');
    });

    it('rechaza un token cuyo emisor no es el tenant que declara (emisor falsificado)', async () => {
      expect(await reasonOf(exchange(await server.idToken({}, { issuerTenant: OTHER_TENANT })))).toBe('invalid');
    });

    it('rechaza un token firmado con una clave que no es la de Microsoft', async () => {
      const { privateKey } = await generateKeyPair('RS256');
      expect(await reasonOf(exchange(await server.idToken({}, { key: privateKey })))).toBe('invalid');
    });

    it('rechaza un token caducado', async () => {
      expect(await reasonOf(exchange(await server.idToken({}, { expiresIn: '-10m' })))).toBe('invalid');
    });

    it('rechaza un token con algoritmo distinto de RS256 (confusión de algoritmo)', async () => {
      const forged = await server.idToken({}, { alg: 'HS256', key: new TextEncoder().encode('x'.repeat(32)) as never });
      expect(await reasonOf(exchange(forged))).toBe('invalid');
    });

    it('rechaza un token sin tenant, sin identificador de cuenta o sin correo', async () => {
      expect(await reasonOf(exchange(await server.idToken({ tid: undefined }, { issuerTenant: TENANT })))).toBe('invalid');
      expect(await reasonOf(exchange(await server.idToken({ oid: undefined })))).toBe('invalid');
      expect(await reasonOf(exchange(await server.idToken({ email: undefined })))).toBe('invalid');
    });

    it('rechaza tokens cuando email_verified o xms_edov es explícitamente false (incluyendo señales contradictorias)', async () => {
      expect(await reasonOf(exchange(await server.idToken({ email_verified: false })))).toBe('invalid');
      expect(await reasonOf(exchange(await server.idToken({ xms_edov: false })))).toBe('invalid');
      expect(await reasonOf(exchange(await server.idToken({ email_verified: 'false' })))).toBe('invalid');
      expect(await reasonOf(exchange(await server.idToken({ xms_edov: 'false' })))).toBe('invalid');
      expect(await reasonOf(exchange(await server.idToken({ email_verified: true, xms_edov: false })))).toBe('invalid');
      expect(await reasonOf(exchange(await server.idToken({ email_verified: false, xms_edov: true })))).toBe('invalid');
    });

    it('no marca emailVerified=true si faltan ambos atributos o no son booleanos true, y acepta señales positivas reales de Entra ID', async () => {
      const missingBoth = await exchange(
        await server.idToken({ email_verified: undefined, xms_edov: undefined }),
      );
      expect(missingBoth.emailVerified).toBe(false);

      const nonBooleanString = await exchange(
        await server.idToken({ email_verified: 'true', xms_edov: undefined }),
      );
      expect(nonBooleanString.emailVerified).toBe(false);

      const nonBooleanNumber = await exchange(
        await server.idToken({ email_verified: undefined, xms_edov: 1 }),
      );
      expect(nonBooleanNumber.emailVerified).toBe(false);

      // Señal nativa real de Microsoft Entra ID v2.0 (email + xms_edov: true sin email_verified)
      const entraPositive = await exchange(
        await server.idToken({ email: 'profe@escuelaing.edu.co', xms_edov: true, email_verified: undefined }),
      );
      expect(entraPositive.emailVerified).toBe(true);

      // Señal OIDC estándar (email_verified: true sin xms_edov)
      const oidcPositive = await exchange(
        await server.idToken({ email: 'profe@escuelaing.edu.co', email_verified: true, xms_edov: undefined }),
      );
      expect(oidcPositive.emailVerified).toBe(true);
    });

    it('no acepta un texto que no es un token', async () => {
      expect(await reasonOf(exchange('esto-no-es-un-jwt'))).toBe('invalid');
    });
  });

  describe('fallos de Microsoft', () => {
    it('un código rechazado (4xx) es inválido: venció, ya se usó o el PKCE no corresponde', async () => {
      expect(await reasonOf(exchange(false, 400))).toBe('invalid');
    });

    it('una respuesta sin id_token es inválida', async () => {
      expect(await reasonOf(exchange(false))).toBe('invalid');
    });

    it('un error del servidor de Microsoft (5xx o 429) es un fallo del servicio, no de la persona', async () => {
      expect(await reasonOf(exchange(false, 503))).toBe('service');
      expect(await reasonOf(exchange(false, 429))).toBe('service');
    });

    it('si no se puede llegar a Microsoft es un fallo del servicio', async () => {
      const unreachable = build([TENANT], 'http://127.0.0.1:1');
      const reason = await reasonOf(
        unreachable.exchangeAndVerify({ code: 'c', codeVerifier: 'v', nonce: NONCE }),
      );
      expect(reason).toBe('service');
    });

    it('si no se pueden obtener las claves públicas es un fallo del servicio', async () => {
      server.jwksStatus = 500;
      server.tokenBehavior = { idToken: await server.idToken() };
      expect(await reasonOf(build().exchangeAndVerify({ code: 'c', codeVerifier: 'v', nonce: NONCE }))).toBe('service');
    });

    it('propaga AbortSignal tanto a /token como a JWKS y respeta cancelación externa', async () => {
      const capturedSignals: { url: string; signal?: AbortSignal | null }[] = [];
      const tokenJwt = await server.idToken();

      const customFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        capturedSignals.push({ url, signal: init?.signal });
        return fetch(input, init);
      };

      const instrumentedClient = new HttpMicrosoftOidcClient({
        clientId: CLIENT_ID,
        clientSecret: 'secreto-de-cliente',
        redirectUri: REDIRECT,
        allowedTenants: [TENANT],
        authorityUrl: server.baseUrl,
        fetchImpl: customFetch,
      });

      server.tokenBehavior = { idToken: tokenJwt };
      const identity = await instrumentedClient.exchangeAndVerify({
        code: 'codigo-signal',
        codeVerifier: 'verificador-1',
        nonce: NONCE,
      });
      expect(identity.oid).toBe('oid-ana');
      expect(capturedSignals).toHaveLength(2);
      expect(capturedSignals[0].url).toContain('/oauth2/v2.0/token');
      expect(capturedSignals[0].signal).toBeInstanceOf(AbortSignal);
      expect(capturedSignals[1].url).toContain('/common/discovery/v2.0/keys');
      expect(capturedSignals[1].signal).toBeInstanceOf(AbortSignal);

      const abortController = new AbortController();
      abortController.abort(new Error('cancelled by caller'));
      expect(
        await reasonOf(
          instrumentedClient.exchangeAndVerify({
            code: 'codigo-aborted',
            codeVerifier: 'verificador-1',
            nonce: NONCE,
            signal: abortController.signal,
          }),
        ),
      ).toBe('service');
    });

    it('aborta dentro del límite de 5000 ms si Microsoft /token o JWKS exceden el timeout', async () => {
      expect(MAX_OIDC_REQUEST_TIMEOUT_MS).toBe(5_000);

      // Slow /token (> 5000 ms) aborted automatically within the 5000 ms hard cap
      const cappedClient = new HttpMicrosoftOidcClient({
        clientId: CLIENT_ID,
        clientSecret: 'secreto-de-cliente',
        redirectUri: REDIRECT,
        allowedTenants: [TENANT],
        authorityUrl: server.baseUrl,
        requestTimeoutMs: 12_000,
      });
      server.tokenDelayMs = 6_500;
      server.tokenBehavior = { idToken: await server.idToken() };

      const startToken = performance.now();
      const tokenReason = await reasonOf(
        cappedClient.exchangeAndVerify({ code: 'slow-token', codeVerifier: 'verificador-1', nonce: NONCE }),
      );
      const elapsedToken = performance.now() - startToken;
      expect(tokenReason).toBe('service');
      expect(elapsedToken).toBeLessThan(5_800);

      // Slow JWKS (> timeout) also aborts cleanly via AbortSignal and yields 'service'
      server.tokenDelayMs = 0;
      server.jwksDelayMs = 1_000;
      const boundedJwksClient = new HttpMicrosoftOidcClient({
        clientId: CLIENT_ID,
        clientSecret: 'secreto-de-cliente',
        redirectUri: REDIRECT,
        allowedTenants: [TENANT],
        authorityUrl: server.baseUrl,
        requestTimeoutMs: 120,
      });
      const startJwks = performance.now();
      const jwksReason = await reasonOf(
        boundedJwksClient.exchangeAndVerify({ code: 'slow-jwks', codeVerifier: 'verificador-1', nonce: NONCE }),
      );
      const elapsedJwks = performance.now() - startJwks;
      expect(jwksReason).toBe('service');
      expect(elapsedJwks).toBeLessThan(600);
    });

    it('cubre también la lectura lenta del cuerpo JSON (/token y JWKS) y no deja timers ni listeners pendientes', async () => {
      const externalController = new AbortController();
      const addSpy = vi.spyOn(externalController.signal, 'addEventListener');
      const removeSpy = vi.spyOn(externalController.signal, 'removeEventListener');

      // 1. Slow /token HTTP body stream against real FakeIdentityServer (200 headers sent immediately, body delayed beyond 120ms)
      server.tokenBehavior = { idToken: await server.idToken() };
      server.tokenBodyDelayMs = 1_000;
      const slowBodyClient = new HttpMicrosoftOidcClient({
        clientId: CLIENT_ID,
        clientSecret: 'secreto-de-cliente',
        redirectUri: REDIRECT,
        allowedTenants: [TENANT],
        authorityUrl: server.baseUrl,
        requestTimeoutMs: 120,
      });

      const startTokenBody = performance.now();
      const tokenBodyReason = await reasonOf(
        slowBodyClient.exchangeAndVerify({
          code: 'slow-token-body',
          codeVerifier: 'verificador-1',
          nonce: NONCE,
          signal: externalController.signal,
        }),
      );
      expect(tokenBodyReason).toBe('service');
      expect(performance.now() - startTokenBody).toBeLessThan(600);
      expect(removeSpy).toHaveBeenCalledTimes(addSpy.mock.calls.length);

      // 2. Slow JWKS HTTP body stream against real FakeIdentityServer (200 /token fast, 200 /keys headers immediate, body delayed)
      server.tokenBodyDelayMs = 0;
      server.jwksBodyDelayMs = 1_000;
      const startJwksBody = performance.now();
      const jwksBodyReason = await reasonOf(
        slowBodyClient.exchangeAndVerify({
          code: 'slow-jwks-body',
          codeVerifier: 'verificador-1',
          nonce: NONCE,
          signal: externalController.signal,
        }),
      );
      expect(jwksBodyReason).toBe('service');
      expect(performance.now() - startJwksBody).toBeLessThan(600);
      expect(removeSpy).toHaveBeenCalledTimes(addSpy.mock.calls.length);
      server.jwksBodyDelayMs = 0;
    });

    it('no deja timers ni listeners pendientes tras cancelar un body colgado o completar rápido', async () => {
      const { publicKey, privateKey } = await generateKeyPair('RS256');
      const jwk = { ...(await exportJWK(publicKey)), kid: 'isolated-kid', alg: 'RS256', use: 'sig' };
      const jwksPayload = { keys: [jwk] };
      const now = new Date();
      const validJwt = await new SignJWT({
        tid: TENANT,
        oid: 'oid-ana',
        email: 'ana.perez@mail.escuelaing.edu.co',
        name: 'Ana Pérez',
        nonce: NONCE,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'isolated-kid' })
        .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
        .setAudience(CLIENT_ID)
        .setIssuedAt(Math.floor(now.getTime() / 1000))
        .setExpirationTime(Math.floor(now.getTime() / 1000) + 300)
        .sign(privateKey);

      const externalController = new AbortController();
      const addSpy = vi.spyOn(externalController.signal, 'addEventListener');
      const removeSpy = vi.spyOn(externalController.signal, 'removeEventListener');

      // Spy ONLY on timers scheduled by HttpMicrosoftOidcClient (independent of Node HTTP keepalive sockets)
      const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
      const originalSetTimeout = globalThis.setTimeout;
      const originalClearTimeout = globalThis.clearTimeout;
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        fn: Parameters<typeof setTimeout>[0],
        ms?: number,
        ...args: unknown[]
      ) => {
        const fromOidcClient = (new Error().stack ?? '').includes('microsoft-oidc.client');
        const id = originalSetTimeout(
          (...cbArgs: unknown[]) => {
            pendingTimers.delete(id);
            if (typeof fn === 'function') (fn as (...a: unknown[]) => void)(...cbArgs);
          },
          ms,
          ...args,
        );
        if (fromOidcClient) pendingTimers.add(id);
        return id;
      }) as typeof setTimeout);
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation((id) => {
        if (id !== undefined) pendingTimers.delete(id as ReturnType<typeof setTimeout>);
        return originalClearTimeout(id as ReturnType<typeof setTimeout>);
      });

      try {
        let cancelCalled = false;
        const hangingJsonFetch: typeof fetch = async () =>
          ({
            ok: true,
            status: 200,
            body: {
              cancel: async () => {
                cancelCalled = true;
              },
            },
            json: () => new Promise(() => {}),
          }) as unknown as Response;

        const isolatedHangingClient = new HttpMicrosoftOidcClient({
          clientId: CLIENT_ID,
          clientSecret: 'secreto-de-cliente',
          redirectUri: REDIRECT,
          allowedTenants: [TENANT],
          authorityUrl: 'https://login.microsoftonline.com',
          requestTimeoutMs: 60,
          fetchImpl: hangingJsonFetch,
        });

        expect(
          await reasonOf(
            isolatedHangingClient.exchangeAndVerify({
              code: 'hanging-json',
              codeVerifier: 'verificador-1',
              nonce: NONCE,
              signal: externalController.signal,
            }),
          ),
        ).toBe('service');
        expect(cancelCalled).toBe(true);
        expect(pendingTimers.size).toBe(0);
        expect(removeSpy).toHaveBeenCalledTimes(addSpy.mock.calls.length);

        const instantFetch: typeof fetch = async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const body = url.includes('/keys') ? jwksPayload : { id_token: validJwt };
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        };

        const fastIsolatedClient = new HttpMicrosoftOidcClient({
          clientId: CLIENT_ID,
          clientSecret: 'secreto-de-cliente',
          redirectUri: REDIRECT,
          allowedTenants: [TENANT],
          authorityUrl: 'https://login.microsoftonline.com',
          requestTimeoutMs: 5_000,
          fetchImpl: instantFetch,
        });

        const identity = await fastIsolatedClient.exchangeAndVerify({
          code: 'fast-cleanup',
          codeVerifier: 'verificador-1',
          nonce: NONCE,
          signal: externalController.signal,
        });
        expect(identity.oid).toBe('oid-ana');
        expect(pendingTimers.size).toBe(0);
        expect(removeSpy).toHaveBeenCalledTimes(addSpy.mock.calls.length);
      } finally {
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
      }
    });
  });
});

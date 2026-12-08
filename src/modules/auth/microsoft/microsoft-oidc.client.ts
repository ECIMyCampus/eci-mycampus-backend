import { createLocalJWKSet, decodeJwt, errors as joseErrors, jwtVerify, type JSONWebKeySet } from 'jose';
import {
  MicrosoftOidcError,
  type AuthorizationRequest,
  type IMicrosoftOidcClient,
  type MicrosoftIdentity,
  type TokenExchange,
} from './microsoft.types';

export const MICROSOFT_AUTHORITY = 'https://login.microsoftonline.com';
export const MAX_OIDC_REQUEST_TIMEOUT_MS = 5_000;
const JWKS_CACHE_MAX_AGE_MS = 600_000;
const JWKS_COOLDOWN_MS = 30_000;

export interface HttpMicrosoftOidcOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Tenants de la Escuela. Con uno solo, el inicio de sesión se limita a él; con varios, Microsoft muestra las organizaciones. */
  allowedTenants: string[];
  /** Solo para pruebas o nubes soberanas; por defecto, el servicio público de Microsoft. */
  authorityUrl?: string;
  fetchImpl?: typeof fetch;
  /** Maximum per-request HTTP timeout in milliseconds (always clamped to <= 5000 ms). */
  requestTimeoutMs?: number;
}

interface IdTokenClaims {
  oid?: unknown;
  tid?: unknown;
  email?: unknown;
  preferred_username?: unknown;
  email_verified?: unknown;
  xms_edov?: unknown;
  name?: unknown;
  nonce?: unknown;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

const isExplicitFalse = (value: unknown): boolean =>
  value === false || (typeof value === 'string' && value.trim().toLowerCase() === 'false');

const isExplicitTrue = (value: unknown): boolean => value === true;

function resolveBoundedTimeoutMs(requestedMs?: number): number {
  if (typeof requestedMs !== 'number' || !Number.isFinite(requestedMs) || requestedMs <= 0) {
    return MAX_OIDC_REQUEST_TIMEOUT_MS;
  }
  return Math.min(requestedMs, MAX_OIDC_REQUEST_TIMEOUT_MS);
}

function isAbortLikeError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError' || error.message.includes('aborted'))
  );
}

function createBoundedSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timeoutError = new DOMException(`OIDC request timed out after ${timeoutMs} ms`, 'TimeoutError');
  let onExternalAbort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason ?? new DOMException('Aborted', 'AbortError'));
  } else {
    timer = setTimeout(() => {
      controller.abort(timeoutError);
    }, timeoutMs);

    if (externalSignal) {
      onExternalAbort = () => {
        controller.abort(externalSignal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
        onExternalAbort = undefined;
      }
    },
  };
}

async function readJsonWithAbort<T>(response: Response, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) {
    throw signal.reason ?? new Error('OIDC response read aborted');
  }

  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      response.json() as Promise<T>,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('OIDC response read aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Cliente de Microsoft Entra ID con flujo de código y PKCE. Valida el token de identidad con las claves públicas
 * de Microsoft: firma (RS256), emisor del tenant, audiencia (esta aplicación), caducidad y nonce.
 */
export class HttpMicrosoftOidcClient implements IMicrosoftOidcClient {
  private readonly authority: string;
  private readonly tenantSegment: string;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly jwksUrl: URL;
  private cachedJwks: { fetchedAt: number; localSet: ReturnType<typeof createLocalJWKSet> } | null = null;

  constructor(private readonly options: HttpMicrosoftOidcOptions) {
    this.authority = (options.authorityUrl ?? MICROSOFT_AUTHORITY).replace(/\/+$/, '');
    this.tenantSegment = options.allowedTenants.length === 1 ? options.allowedTenants[0] : 'organizations';
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = resolveBoundedTimeoutMs(options.requestTimeoutMs);
    this.jwksUrl = new URL(`${this.authority}/common/discovery/v2.0/keys`);
  }

  buildAuthorizationUrl({ state, nonce, codeChallenge }: AuthorizationRequest): string {
    const url = new URL(`${this.authority}/${this.tenantSegment}/oauth2/v2.0/authorize`);
    url.search = new URLSearchParams({
      client_id: this.options.clientId,
      response_type: 'code',
      redirect_uri: this.options.redirectUri,
      response_mode: 'query',
      scope: 'openid profile email',
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return url.toString();
  }

  async exchangeAndVerify({ code, codeVerifier, nonce, signal }: TokenExchange): Promise<MicrosoftIdentity> {
    const idToken = await this.exchangeCode(code, codeVerifier, signal);
    return this.verify(idToken, nonce, signal);
  }

  private async exchangeCode(code: string, codeVerifier: string, externalSignal?: AbortSignal): Promise<string> {
    const { signal, cleanup } = createBoundedSignal(this.requestTimeoutMs, externalSignal);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.authority}/${this.tenantSegment}/oauth2/v2.0/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: this.options.clientId,
            client_secret: this.options.clientSecret,
            grant_type: 'authorization_code',
            code,
            redirect_uri: this.options.redirectUri,
            code_verifier: codeVerifier,
          }),
          signal,
        });
      } catch {
        throw new MicrosoftOidcError('service', 'Microsoft no respondió al intercambiar el código.');
      }

      if (response.status >= 500 || response.status === 429) {
        await response.body?.cancel?.().catch(() => {});
        throw new MicrosoftOidcError('service', `Microsoft respondió ${response.status} al intercambiar el código.`);
      }
      if (!response.ok) {
        // 4xx: código vencido, repetido o verificador PKCE que no corresponde.
        await response.body?.cancel?.().catch(() => {});
        throw new MicrosoftOidcError('invalid', 'Microsoft rechazó el código de autorización.');
      }

      let body: { id_token?: unknown } | null = null;
      try {
        body = await readJsonWithAbort<{ id_token?: unknown }>(response, signal);
      } catch (error) {
        if (signal.aborted || isAbortLikeError(error)) {
          void response.body?.cancel?.().catch(() => {});
          throw new MicrosoftOidcError('service', 'Microsoft no respondió al intercambiar el código.');
        }
        body = null;
      }

      const idToken = text(body?.id_token);
      if (!idToken) throw new MicrosoftOidcError('invalid', 'Microsoft no entregó un token de identidad.');
      return idToken;
    } finally {
      cleanup();
    }
  }

  private async reloadJwks(externalSignal?: AbortSignal): Promise<ReturnType<typeof createLocalJWKSet>> {
    const { signal, cleanup } = createBoundedSignal(this.requestTimeoutMs, externalSignal);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(this.jwksUrl, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal,
        });
      } catch {
        throw new MicrosoftOidcError('service', 'No se pudieron obtener las claves de Microsoft.');
      }

      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new MicrosoftOidcError('service', 'No se pudieron obtener las claves de Microsoft.');
      }

      const jwks = await readJsonWithAbort<JSONWebKeySet>(response, signal).catch((error) => {
        if (signal.aborted || isAbortLikeError(error)) {
          void response.body?.cancel?.().catch(() => {});
        }
        return null;
      });
      if (!jwks) {
        throw new MicrosoftOidcError('service', 'No se pudieron obtener las claves de Microsoft.');
      }

      try {
        const localSet = createLocalJWKSet(jwks);
        this.cachedJwks = { fetchedAt: Date.now(), localSet };
        return localSet;
      } catch {
        throw new MicrosoftOidcError('service', 'No se pudieron obtener las claves de Microsoft.');
      }
    } finally {
      cleanup();
    }
  }

  private createKeyResolver(externalSignal?: AbortSignal): Parameters<typeof jwtVerify>[1] {
    return async (protectedHeader, token) => {
      const now = Date.now();
      let localSet =
        this.cachedJwks && now - this.cachedJwks.fetchedAt < JWKS_CACHE_MAX_AGE_MS
          ? this.cachedJwks.localSet
          : await this.reloadJwks(externalSignal);

      try {
        return await localSet(protectedHeader, token);
      } catch (error) {
        const coolingDown = Boolean(this.cachedJwks && Date.now() - this.cachedJwks.fetchedAt < JWKS_COOLDOWN_MS);
        if (error instanceof joseErrors.JWKSNoMatchingKey && !coolingDown) {
          localSet = await this.reloadJwks(externalSignal);
          return localSet(protectedHeader, token);
        }
        throw error;
      }
    };
  }

  private async verify(idToken: string, expectedNonce: string, externalSignal?: AbortSignal): Promise<MicrosoftIdentity> {
    let claims: IdTokenClaims;
    try {
      // El emisor depende del tenant de la cuenta: se lee primero y la firma se verifica enseguida contra ese emisor.
      const tenantId = text(decodeJwt(idToken).tid);
      if (!tenantId) throw new MicrosoftOidcError('invalid', 'El token no indica el tenant de la cuenta.');

      const { payload } = await jwtVerify(idToken, this.createKeyResolver(externalSignal), {
        algorithms: ['RS256'],
        audience: this.options.clientId,
        issuer: `${this.authority}/${tenantId}/v2.0`,
        clockTolerance: 30,
      });
      claims = payload as IdTokenClaims;
    } catch (error) {
      if (error instanceof MicrosoftOidcError) throw error;
      // Sin red o con Microsoft caído no se pudieron obtener las claves: no es culpa de la persona.
      const unreachable =
        error instanceof joseErrors.JWKSTimeout ||
        (error instanceof joseErrors.JOSEError && error.code === 'ERR_JOSE_GENERIC') ||
        error instanceof TypeError;
      throw new MicrosoftOidcError(
        unreachable ? 'service' : 'invalid',
        unreachable ? 'No se pudieron obtener las claves de Microsoft.' : 'El token de identidad no es válido.',
      );
    }

    if (text(claims.nonce) !== expectedNonce) {
      throw new MicrosoftOidcError('invalid', 'El nonce del token no coincide con el del inicio de sesión.');
    }

    const oid = text(claims.oid);
    const tenantId = text(claims.tid);
    const primaryEmail = text(claims.email);
    const fallbackEmail = text(claims.preferred_username);
    const email = primaryEmail ?? fallbackEmail;
    if (!oid || !tenantId || !email) {
      throw new MicrosoftOidcError('invalid', 'El token no trae la identidad mínima (oid, tid y correo).');
    }
    if (isExplicitFalse(claims.email_verified) || isExplicitFalse(claims.xms_edov)) {
      throw new MicrosoftOidcError('invalid', 'El correo institucional de Microsoft no está verificado.');
    }

    // Microsoft Entra ID v2.0 omits OIDC `email_verified` by default and uses optional claim `xms_edov`
    // (evaluated against the `email` claim) to assert verified domain ownership. Never assume verified
    // when neither positive signal is present.
    const emailVerified =
      isExplicitTrue(claims.email_verified) || (primaryEmail !== null && isExplicitTrue(claims.xms_edov));

    return {
      oid,
      tenantId,
      email: email.toLowerCase(),
      emailVerified,
      fullName: text(claims.name) ?? email.split('@')[0],
    };
  }
}

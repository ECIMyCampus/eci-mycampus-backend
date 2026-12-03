import { createRemoteJWKSet, decodeJwt, errors as joseErrors, jwtVerify } from 'jose';
import {
  MicrosoftOidcError,
  type AuthorizationRequest,
  type IMicrosoftOidcClient,
  type MicrosoftIdentity,
  type TokenExchange,
} from './microsoft.types';

export const MICROSOFT_AUTHORITY = 'https://login.microsoftonline.com';
const REQUEST_TIMEOUT_MS = 8_000;

export interface HttpMicrosoftOidcOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Tenants de la Escuela. Con uno solo, el inicio de sesión se limita a él; con varios, Microsoft muestra las organizaciones. */
  allowedTenants: string[];
  /** Solo para pruebas o nubes soberanas; por defecto, el servicio público de Microsoft. */
  authorityUrl?: string;
  fetchImpl?: typeof fetch;
}

interface IdTokenClaims {
  oid?: unknown;
  tid?: unknown;
  email?: unknown;
  preferred_username?: unknown;
  name?: unknown;
  nonce?: unknown;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * Cliente de Microsoft Entra ID con flujo de código y PKCE. Valida el token de identidad con las claves públicas
 * de Microsoft: firma (RS256), emisor del tenant, audiencia (esta aplicación), caducidad y nonce.
 */
export class HttpMicrosoftOidcClient implements IMicrosoftOidcClient {
  private readonly authority: string;
  private readonly tenantSegment: string;
  private readonly fetchImpl: typeof fetch;
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly options: HttpMicrosoftOidcOptions) {
    this.authority = (options.authorityUrl ?? MICROSOFT_AUTHORITY).replace(/\/+$/, '');
    this.tenantSegment = options.allowedTenants.length === 1 ? options.allowedTenants[0] : 'organizations';
    this.fetchImpl = options.fetchImpl ?? fetch;
    // Las claves son las mismas para todos los tenants y se guardan en memoria entre peticiones.
    this.jwks = createRemoteJWKSet(new URL(`${this.authority}/common/discovery/v2.0/keys`), {
      timeoutDuration: REQUEST_TIMEOUT_MS,
    });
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

  async exchangeAndVerify({ code, codeVerifier, nonce }: TokenExchange): Promise<MicrosoftIdentity> {
    const idToken = await this.exchangeCode(code, codeVerifier);
    return this.verify(idToken, nonce);
  }

  private async exchangeCode(code: string, codeVerifier: string): Promise<string> {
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
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new MicrosoftOidcError('service', 'Microsoft no respondió al intercambiar el código.');
    }

    if (response.status >= 500 || response.status === 429) {
      throw new MicrosoftOidcError('service', `Microsoft respondió ${response.status} al intercambiar el código.`);
    }
    if (!response.ok) {
      // 4xx: código vencido, repetido o verificador PKCE que no corresponde.
      throw new MicrosoftOidcError('invalid', 'Microsoft rechazó el código de autorización.');
    }

    const body = (await response.json().catch(() => null)) as { id_token?: unknown } | null;
    const idToken = text(body?.id_token);
    if (!idToken) throw new MicrosoftOidcError('invalid', 'Microsoft no entregó un token de identidad.');
    return idToken;
  }

  private async verify(idToken: string, expectedNonce: string): Promise<MicrosoftIdentity> {
    let claims: IdTokenClaims;
    try {
      // El emisor depende del tenant de la cuenta: se lee primero y la firma se verifica enseguida contra ese emisor.
      const tenantId = text(decodeJwt(idToken).tid);
      if (!tenantId) throw new MicrosoftOidcError('invalid', 'El token no indica el tenant de la cuenta.');

      const { payload } = await jwtVerify(idToken, this.jwks, {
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
    const email = text(claims.email) ?? text(claims.preferred_username);
    if (!oid || !tenantId || !email) {
      throw new MicrosoftOidcError('invalid', 'El token no trae la identidad mínima (oid, tid y correo).');
    }
    return { oid, tenantId, email: email.toLowerCase(), fullName: text(claims.name) ?? email.split('@')[0] };
  }
}

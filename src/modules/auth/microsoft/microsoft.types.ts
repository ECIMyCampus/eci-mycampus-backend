/** Error query codes used by `/login?error=<reason>` to explain why Microsoft sign-in failed. */
export type MicrosoftAccessError = 'dominio' | 'cancelado' | 'expirado' | 'servicio' | 'desactivada';

/** Verified Microsoft account identity: the minimal data retained from Microsoft's response. */
export interface MicrosoftIdentity {
  /** Stable account identifier (`oid` claim): remains invariant across email changes. */
  oid: string;
  /** Account tenant ID (`tid` claim). */
  tenantId: string;
  email: string;
  emailVerified: boolean;
  fullName: string;
}

export interface AuthorizationRequest {
  state: string;
  nonce: string;
  codeChallenge: string;
}

export interface TokenExchange {
  code: string;
  codeVerifier: string;
  nonce: string;
  signal?: AbortSignal;
}

/**
 * Upstream Microsoft OIDC failure category:
 * - `service`: Microsoft was unreachable or returned a server error (retryable).
 * - `invalid`: authorization code or ID token failed validation (signature, issuer, audience, nonce, or expiry).
 */
export class MicrosoftOidcError extends Error {
  constructor(
    readonly reason: 'service' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'MicrosoftOidcError';
  }
}

/** Microsoft Entra ID OpenID Connect client. Tests inject a simulated identity server double. */
export interface IMicrosoftOidcClient {
  buildAuthorizationUrl(request: AuthorizationRequest): string;
  /** Exchanges the authorization code for an ID token and validates all claims without persisting tokens. */
  exchangeAndVerify(exchange: TokenExchange): Promise<MicrosoftIdentity>;
}

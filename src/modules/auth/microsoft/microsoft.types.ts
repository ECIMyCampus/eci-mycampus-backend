/** Motivos con los que la pantalla de acceso explica por qué no se pudo entrar (`/login?error=<motivo>`). */
export type MicrosoftAccessError = 'dominio' | 'cancelado' | 'expirado' | 'servicio' | 'desactivada';

/** Cuenta de Microsoft ya verificada: lo único que el backend conserva de la respuesta de Microsoft. */
export interface MicrosoftIdentity {
  /** Identificador estable de la cuenta (claim `oid`): no cambia aunque cambie el correo. */
  oid: string;
  /** Tenant (organización) de la cuenta (claim `tid`). */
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
 * Por qué falló la comunicación con Microsoft:
 * - `service`: Microsoft no respondió o respondió con un error suyo (se puede reintentar).
 * - `invalid`: el código o el token no son válidos (firma, emisor, audiencia, nonce o caducidad).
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

/** Cliente OpenID Connect de Microsoft Entra ID. Las pruebas lo reemplazan por un servidor de identidad simulado. */
export interface IMicrosoftOidcClient {
  buildAuthorizationUrl(request: AuthorizationRequest): string;
  /** Cambia el código por el token de identidad y lo valida por completo. No se guarda ningún token. */
  exchangeAndVerify(exchange: TokenExchange): Promise<MicrosoftIdentity>;
}

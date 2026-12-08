import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair, type JWK, type KeyLike } from 'jose';

export const TENANT = '11111111-1111-1111-1111-111111111111';
export const OTHER_TENANT = '99999999-9999-9999-9999-999999999999';
export const CLIENT_ID = 'client-id-eci';
export const KID = 'kid-1';

export interface TokenBehavior {
  status?: number;
  /** Si es `false` no se devuelve `id_token` (respuesta incompleta). */
  idToken?: string | false;
}

/** Servidor de identidad simulado: publica las claves públicas y entrega tokens firmados, sin llamar a Microsoft. */
export class FakeIdentityServer {
  private server!: Server;
  private privateKey!: KeyLike;
  private publicJwk!: JWK;
  jwksStatus = 200;
  jwksDelayMs = 0;
  tokenDelayMs = 0;
  tokenBehavior: TokenBehavior = {};
  readonly tokenRequests: URLSearchParams[] = [];
  baseUrl = '';

  async start(): Promise<void> {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    this.privateKey = privateKey;
    this.publicJwk = { ...(await exportJWK(publicKey)), kid: KID, alg: 'RS256', use: 'sig' };

    this.server = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/common/discovery/v2.0/keys') {
        const respondJwks = () => {
          if (res.writableEnded) return;
          res.statusCode = this.jwksStatus;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ keys: [this.publicJwk] }));
        };
        if (this.jwksDelayMs > 0) {
          const timer = setTimeout(respondJwks, this.jwksDelayMs);
          res.on('close', () => {
            if (!res.writableFinished) clearTimeout(timer);
          });
        } else {
          respondJwks();
        }
        return;
      }
      if (req.method === 'POST' && req.url?.endsWith('/oauth2/v2.0/token')) {
        void this.readBody(req).then((body) => {
          if (res.writableEnded || res.destroyed) return;
          this.tokenRequests.push(new URLSearchParams(body));
          const respondToken = () => {
            if (res.writableEnded || res.destroyed) return;
            const behavior = this.tokenBehavior;
            res.statusCode = behavior.status ?? 200;
            res.setHeader('content-type', 'application/json');
            if ((behavior.status ?? 200) >= 400) return res.end(JSON.stringify({ error: 'invalid_grant' }));
            res.end(JSON.stringify(behavior.idToken === false ? {} : { id_token: behavior.idToken, token_type: 'Bearer' }));
          };
          if (this.tokenDelayMs > 0) {
            const timer = setTimeout(respondToken, this.tokenDelayMs);
            res.on('close', () => {
              if (!res.writableFinished) clearTimeout(timer);
            });
          } else {
            respondToken();
          }
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Firma un token de identidad con la clave del servidor (o con otra, para probar firmas falsas). */
  async idToken(
    claims: Record<string, unknown> = {},
    options: { issuerTenant?: string; audience?: string; key?: KeyLike; expiresIn?: string; alg?: string } = {},
  ): Promise<string> {
    const tid = (claims.tid as string | undefined) ?? TENANT;
    return new SignJWT({
      tid,
      oid: 'oid-ana',
      email: 'Ana.Perez@mail.escuelaing.edu.co',
      name: 'Ana Pérez',
      nonce: 'nonce-esperado',
      ...claims,
    })
      .setProtectedHeader({ alg: options.alg ?? 'RS256', kid: KID })
      .setIssuer(`${this.baseUrl}/${options.issuerTenant ?? tid}/v2.0`)
      .setAudience(options.audience ?? CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime(options.expiresIn ?? '5m')
      .sign(options.key ?? this.privateKey);
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
      let data = '';
      req.on('data', (chunk) => (data += chunk));
      req.on('end', () => resolve(data));
    });
  }
}

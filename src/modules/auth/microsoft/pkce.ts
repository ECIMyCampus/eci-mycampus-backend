import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Valor aleatorio, seguro para URL, con `bytes` bytes de entropía (por defecto 32 → 256 bits). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Desafío PKCE (método S256) del verificador: base64url(SHA-256(verificador)). */
export function codeChallengeFor(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** Compara dos textos en tiempo constante (state y nonce no deben filtrarse por tiempos de respuesta). */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

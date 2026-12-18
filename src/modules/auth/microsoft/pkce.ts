import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Generates a URL-safe random token with `bytes` bytes of entropy (default 32 -> 256 bits). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Computes the S256 PKCE code challenge from a verifier: base64url(SHA-256(verifier)). */
export function codeChallengeFor(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** Compares two strings in constant time to prevent timing leaks on state and nonce values. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

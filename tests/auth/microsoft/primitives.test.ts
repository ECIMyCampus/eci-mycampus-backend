import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  FLOW_TTL_SECONDS,
  PENDING_TTL_SECONDS,
  decodeFlow,
  decodePending,
  encodeFlow,
  encodePending,
} from '../../../src/modules/auth/microsoft/flow-cookie';
import { codeChallengeFor, randomToken, safeEqual } from '../../../src/modules/auth/microsoft/pkce';
import { safeReturnPath } from '../../../src/modules/auth/microsoft/return-path';

describe('PKCE, state, and nonce', () => {
  it('challenge is base64url(SHA-256(verifier)), as required by S256 method', () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const expected = createHash('sha256').update(verifier).digest('base64url');
    expect(codeChallengeFor(verifier)).toBe(expected);
    // Test vector from RFC 7636, Appendix B.
    expect(codeChallengeFor(verifier)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('generates distinct, long, URL-safe values', () => {
    const values = new Set(Array.from({ length: 50 }, () => randomToken()));
    expect(values.size).toBe(50);
    for (const value of values) {
      expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
    expect(randomToken(48)).toHaveLength(64);
  });

  it('compares in constant time and rejects unequal lengths', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', 'a')).toBe(false);
  });
});

describe('return path (volver)', () => {
  it('accepts internal paths with query strings and hash fragments', () => {
    expect(safeReturnPath('/')).toBe('/');
    expect(safeReturnPath('/eventos/abc')).toBe('/eventos/abc');
    expect(safeReturnPath('/mis-eventos?dia=hoy#proximos')).toBe('/mis-eventos?dia=hoy#proximos');
  });

  it.each([
    ['https://sitio-malicioso.com'],
    ['http://sitio-malicioso.com/ruta'],
    ['//sitio-malicioso.com'],
    ['/\\sitio-malicioso.com'],
    ['\\\\sitio-malicioso.com'],
    ['/ruta\\otra'],
    ['javascript:alert(1)'],
    ['/javascript:alert(1)'],
    ['/ruta\r\nSet-Cookie: x=1'],
    ['/ruta\u0000'],
    ['evil.com'],
    [''],
  ])('ignores unsafe destination %j and falls back to root', (raw) => {
    expect(safeReturnPath(raw)).toBe('/');
  });

  it('does not redirect back to sign-in screens (would loop) or accept oversized paths', () => {
    expect(safeReturnPath('/login')).toBe('/');
    expect(safeReturnPath('/login?error=dominio')).toBe('/');
    expect(safeReturnPath('/bienvenida?volver=/')).toBe('/');
    expect(safeReturnPath('/' + 'a'.repeat(600))).toBe('/');
    expect(safeReturnPath(undefined)).toBe('/');
    expect(safeReturnPath(null)).toBe('/');
  });
});

describe('flow cookies', () => {
  const flow = { state: 's'.repeat(43), nonce: 'n'.repeat(43), codeVerifier: 'v'.repeat(64), volver: '/eventos/1' };
  const pending = { oid: 'oid-1', tenantId: 'tenant-1', email: 'ana@mail.escuelaing.edu.co', fullName: 'Ana Pérez', volver: '/' };

  it('recovers stored state while unexpired', () => {
    const now = Date.UTC(2026, 11, 2, 12);
    expect(decodeFlow(encodeFlow(flow, now), now + 60_000)).toMatchObject({ kind: 'flow', ...flow });
    expect(decodePending(encodePending(pending, now), now + 60_000)).toMatchObject({ kind: 'pending', ...pending });
  });

  it('expires flow cookie after 10 minutes and pending onboarding session after 15 minutes', () => {
    const now = Date.UTC(2026, 11, 2, 12);
    expect(decodeFlow(encodeFlow(flow, now), now + FLOW_TTL_SECONDS * 1000 - 1)).not.toBeNull();
    expect(decodeFlow(encodeFlow(flow, now), now + FLOW_TTL_SECONDS * 1000)).toBeNull();
    expect(decodePending(encodePending(pending, now), now + PENDING_TTL_SECONDS * 1000 - 1)).not.toBeNull();
    expect(decodePending(encodePending(pending, now), now + PENDING_TTL_SECONDS * 1000)).toBeNull();
  });

  it('does not cross-decode cookies, garbage, or empty values', () => {
    const now = Date.now();
    expect(decodePending(encodeFlow(flow, now))).toBeNull();
    expect(decodeFlow(encodePending(pending, now))).toBeNull();
    expect(decodeFlow('no-es-base64-json')).toBeNull();
    expect(decodeFlow(Buffer.from('{"kind":"flow"}').toString('base64url'))).toBeNull();
    expect(decodeFlow(undefined)).toBeNull();
    expect(decodeFlow('')).toBeNull();
  });

  it('rejects overly short state or verifier (not issued by this server)', () => {
    const weak = encodeFlow({ ...flow, state: 'corto' });
    expect(decodeFlow(weak)).toBeNull();
  });
});

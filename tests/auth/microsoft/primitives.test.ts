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

describe('PKCE, state y nonce', () => {
  it('el desafío es base64url(SHA-256(verificador)), como exige el método S256', () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const expected = createHash('sha256').update(verifier).digest('base64url');
    expect(codeChallengeFor(verifier)).toBe(expected);
    // Vector de prueba del RFC 7636, apéndice B.
    expect(codeChallengeFor(verifier)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('genera valores distintos, largos y seguros para URL', () => {
    const values = new Set(Array.from({ length: 50 }, () => randomToken()));
    expect(values.size).toBe(50);
    for (const value of values) {
      expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
    expect(randomToken(48)).toHaveLength(64);
  });

  it('compara en tiempo constante y rechaza longitudes distintas', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', 'a')).toBe(false);
  });
});

describe('ruta de regreso (volver)', () => {
  it('acepta rutas internas, con consulta y ancla', () => {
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
  ])('ignora el destino peligroso %j y vuelve al inicio', (raw) => {
    expect(safeReturnPath(raw)).toBe('/');
  });

  it('no vuelve a las pantallas de entrada (sería un bucle) ni acepta rutas enormes', () => {
    expect(safeReturnPath('/login')).toBe('/');
    expect(safeReturnPath('/login?error=dominio')).toBe('/');
    expect(safeReturnPath('/bienvenida?volver=/')).toBe('/');
    expect(safeReturnPath('/' + 'a'.repeat(600))).toBe('/');
    expect(safeReturnPath(undefined)).toBe('/');
    expect(safeReturnPath(null)).toBe('/');
  });
});

describe('cookies del flujo', () => {
  const flow = { state: 's'.repeat(43), nonce: 'n'.repeat(43), codeVerifier: 'v'.repeat(64), volver: '/eventos/1' };
  const pending = { oid: 'oid-1', tenantId: 'tenant-1', email: 'ana@mail.escuelaing.edu.co', fullName: 'Ana Pérez', volver: '/' };

  it('recupera lo guardado mientras no caduque', () => {
    const now = Date.UTC(2026, 11, 2, 12);
    expect(decodeFlow(encodeFlow(flow, now), now + 60_000)).toMatchObject({ kind: 'flow', ...flow });
    expect(decodePending(encodePending(pending, now), now + 60_000)).toMatchObject({ kind: 'pending', ...pending });
  });

  it('caduca a los 10 minutos el flujo y a los 15 la sesión de bienvenida', () => {
    const now = Date.UTC(2026, 11, 2, 12);
    expect(decodeFlow(encodeFlow(flow, now), now + FLOW_TTL_SECONDS * 1000 - 1)).not.toBeNull();
    expect(decodeFlow(encodeFlow(flow, now), now + FLOW_TTL_SECONDS * 1000)).toBeNull();
    expect(decodePending(encodePending(pending, now), now + PENDING_TTL_SECONDS * 1000 - 1)).not.toBeNull();
    expect(decodePending(encodePending(pending, now), now + PENDING_TTL_SECONDS * 1000)).toBeNull();
  });

  it('una cookie no sirve como la otra, ni basura, ni vacía', () => {
    const now = Date.now();
    expect(decodePending(encodeFlow(flow, now))).toBeNull();
    expect(decodeFlow(encodePending(pending, now))).toBeNull();
    expect(decodeFlow('no-es-base64-json')).toBeNull();
    expect(decodeFlow(Buffer.from('{"kind":"flow"}').toString('base64url'))).toBeNull();
    expect(decodeFlow(undefined)).toBeNull();
    expect(decodeFlow('')).toBeNull();
  });

  it('rechaza un state o un verificador demasiado cortos (no son de este servidor)', () => {
    const weak = encodeFlow({ ...flow, state: 'corto' });
    expect(decodeFlow(weak)).toBeNull();
  });
});

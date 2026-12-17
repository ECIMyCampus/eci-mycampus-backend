import { describe, expect, it } from 'vitest';
import {
  computeJsonEtag,
  matchesIfNoneMatch,
  parseEntityTag,
  parseIfNoneMatch,
} from '../../src/shared/http/etag';

describe('HTTP ETag & RFC 9110 If-None-Match parser (PR-4.1)', () => {
  it('parseEntityTag valida tags fuertes, débiles (W/ case-sensitive) y rechaza sintaxis inválida', () => {
    expect(parseEntityTag('"abc123"')).toEqual({ weak: false, opaqueTag: 'abc123' });
    expect(parseEntityTag('W/"abc123"')).toEqual({ weak: true, opaqueTag: 'abc123' });
    expect(parseEntityTag('  "a,b,c"  ')).toEqual({ weak: false, opaqueTag: 'a,b,c' });
    expect(parseEntityTag('""')).toEqual({ weak: false, opaqueTag: '' });

    // RFC 9110 §8.8.3: `W/` es sensible a mayúsculas y no admite espacios entre `W/` y `"`
    expect(parseEntityTag('w/"abc123"')).toBeNull();
    expect(parseEntityTag('W/ "abc123"')).toBeNull();
    expect(parseEntityTag('abc123')).toBeNull();
    expect(parseEntityTag('"unclosed')).toBeNull();
    expect(parseEntityTag('"bad space"')).toBeNull();
    expect(parseEntityTag('"abc" trailing')).toBeNull();
  });

  it('parseIfNoneMatch preserva comas dentro de entity-tags entrecomillados sin dividir ingenuamente', () => {
    expect(parseIfNoneMatch('"a,*,b"')).toEqual({
      kind: 'tags',
      tags: [{ weak: false, opaqueTag: 'a,*,b' }],
    });

    expect(parseIfNoneMatch('W/"foo,bar", "baz,qux"')).toEqual({
      kind: 'tags',
      tags: [
        { weak: true, opaqueTag: 'foo,bar' },
        { weak: false, opaqueTag: 'baz,qux' },
      ],
    });

    expect(parseIfNoneMatch(', "first", , W/"second" ,')).toEqual({
      kind: 'tags',
      tags: [
        { weak: false, opaqueTag: 'first' },
        { weak: true, opaqueTag: 'second' },
      ],
    });

    expect(parseIfNoneMatch(['"one,1"', 'W/"two"'])).toEqual({
      kind: 'tags',
      tags: [
        { weak: false, opaqueTag: 'one,1' },
        { weak: true, opaqueTag: 'two' },
      ],
    });

    expect(parseIfNoneMatch('  *  ')).toEqual({ kind: 'wildcard' });
    expect(parseIfNoneMatch('*foo')).toEqual({ kind: 'invalid' });
    expect(parseIfNoneMatch('*, "a"')).toEqual({ kind: 'invalid' });
    expect(parseIfNoneMatch('w/"lower"')).toEqual({ kind: 'invalid' });
    expect(parseIfNoneMatch('"ok" extra')).toEqual({ kind: 'invalid' });
  });

  it('matchesIfNoneMatch aplica comparación débil RFC 9110 y evita falsos positivos ante comas o malformación', () => {
    const serverEtag = computeJsonEtag([{ id: '1', name: 'Sistemas' }]);
    const quotedWithCommas = '"part1,*,part2"';

    expect(matchesIfNoneMatch(serverEtag, serverEtag)).toBe(true);
    expect(matchesIfNoneMatch(`W/${serverEtag}`, serverEtag)).toBe(true);
    expect(matchesIfNoneMatch(serverEtag, `W/${serverEtag}`)).toBe(true);
    expect(matchesIfNoneMatch('*', serverEtag)).toBe(true);
    expect(matchesIfNoneMatch(`"other,1", ${serverEtag}`, serverEtag)).toBe(true);
    expect(matchesIfNoneMatch(quotedWithCommas, quotedWithCommas)).toBe(true);

    // `*` dentro de comillas NO actúa como comodín
    expect(matchesIfNoneMatch('"a,*,b"', serverEtag)).toBe(false);
    // Lista con `w/` minúscula, sin comillas o truncada falla seguro (false -> 200 OK)
    expect(matchesIfNoneMatch(`w/${serverEtag}`, serverEtag)).toBe(false);
    expect(matchesIfNoneMatch(serverEtag.slice(1, -1), serverEtag)).toBe(false);
    expect(matchesIfNoneMatch(`${serverEtag}, broken`, serverEtag)).toBe(false);
    expect(matchesIfNoneMatch(undefined, serverEtag)).toBe(false);
    expect(matchesIfNoneMatch(serverEtag, 'invalid-server-etag')).toBe(false);
  });
});

import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export const PUBLIC_CATALOG_CACHE_CONTROL = 'public, max-age=300';

export interface ParsedEntityTag {
  weak: boolean;
  /** Unquoted `opaque-tag` content (RFC 9110 §8.8.3). */
  opaqueTag: string;
}

export type ParsedIfNoneMatch =
  | { kind: 'wildcard' }
  | { kind: 'tags'; tags: ParsedEntityTag[] }
  | { kind: 'invalid' };

/** Computes a deterministic strong RFC 9110 ETag for a serialized JSON response payload. */
export function computeJsonEtag(payload: unknown): string {
  const serialized = JSON.stringify(payload) ?? 'null';
  const digest = createHash('sha256').update(serialized).digest('base64url');
  return `"${digest}"`;
}

function isOws(charCode: number): boolean {
  return charCode === 0x20 || charCode === 0x09;
}

/** Validates RFC 9110 §8.8.3 `etagc = %x21 / %x23-7E / obs-text` (excludes CTLs, SP, DQUOTE, DEL). */
function isValidEtagChar(charCode: number): boolean {
  return charCode === 0x21 || (charCode >= 0x23 && charCode <= 0x7e) || charCode >= 0x80;
}

function skipOws(input: string, start: number): number {
  let index = start;
  while (index < input.length && isOws(input.charCodeAt(index))) {
    index += 1;
  }
  return index;
}

function readEntityTagAt(input: string, start: number): { tag: ParsedEntityTag; nextIndex: number } | null {
  let index = start;
  let weak = false;

  // RFC 9110 §8.8.3: weak prefix `W/` is case-sensitive and cannot have whitespace before DQUOTE.
  if (input.startsWith('W/', index)) {
    weak = true;
    index += 2;
  }

  if (index >= input.length || input[index] !== '"') {
    return null;
  }
  index += 1;

  const contentStart = index;
  while (index < input.length && input[index] !== '"') {
    if (!isValidEtagChar(input.charCodeAt(index))) {
      return null;
    }
    index += 1;
  }

  if (index >= input.length || input[index] !== '"') {
    return null;
  }

  return {
    tag: { weak, opaqueTag: input.slice(contentStart, index) },
    nextIndex: index + 1,
  };
}

/** Parses a single RFC 9110 `entity-tag` (`[ "W/" ] DQUOTE *etagc DQUOTE`). */
export function parseEntityTag(raw: string): ParsedEntityTag | null {
  const start = skipOws(raw, 0);
  const parsed = readEntityTagAt(raw, start);
  if (!parsed) return null;
  const end = skipOws(raw, parsed.nextIndex);
  return end === raw.length ? parsed.tag : null;
}

/**
 * Parses an HTTP `If-None-Match` header value according to RFC 9110 §13.1.2 (`"*"` or `#entity-tag`),
 * preserving commas inside quoted opaque tags and failing safely on malformed headers.
 */
export function parseIfNoneMatch(headerValue: string | string[] | undefined): ParsedIfNoneMatch {
  if (headerValue === undefined) {
    return { kind: 'tags', tags: [] };
  }

  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  let index = skipOws(raw, 0);
  if (index >= raw.length) {
    return { kind: 'tags', tags: [] };
  }

  if (raw[index] === '*') {
    const afterStar = skipOws(raw, index + 1);
    return afterStar === raw.length ? { kind: 'wildcard' } : { kind: 'invalid' };
  }

  const tags: ParsedEntityTag[] = [];
  let expectElement = true;

  while (index < raw.length) {
    if (raw[index] === ',') {
      index = skipOws(raw, index + 1);
      expectElement = true;
      continue;
    }
    if (!expectElement) {
      return { kind: 'invalid' };
    }

    const parsed = readEntityTagAt(raw, index);
    if (!parsed) {
      return { kind: 'invalid' };
    }
    tags.push(parsed.tag);
    index = skipOws(raw, parsed.nextIndex);
    expectElement = false;
  }

  return { kind: 'tags', tags };
}

/**
 * Checks whether an HTTP `If-None-Match` header matches the current ETag
 * using the RFC 9110 §8.8.3.2 weak comparison function required by §13.1.2.
 */
export function matchesIfNoneMatch(headerValue: string | string[] | undefined, etag: string): boolean {
  const target = parseEntityTag(etag);
  if (!target) return false;

  const parsedHeader = parseIfNoneMatch(headerValue);
  if (parsedHeader.kind === 'invalid') return false;
  if (parsedHeader.kind === 'wildcard') return true;

  return parsedHeader.tags.some((candidate) => candidate.opaqueTag === target.opaqueTag);
}

/**
 * Emits `ETag` and `Cache-Control: public, max-age=300` for public catalog GET endpoints,
 * returning `304 Not Modified` when `If-None-Match` matches.
 */
export function sendWithPublicEtag(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
): FastifyReply {
  const etag = computeJsonEtag(payload);
  reply.header('ETag', etag);
  reply.header('Cache-Control', PUBLIC_CATALOG_CACHE_CONTROL);

  if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
    return reply.status(304).send();
  }

  return reply.status(200).send(payload);
}

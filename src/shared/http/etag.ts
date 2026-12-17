import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export const PUBLIC_CATALOG_CACHE_CONTROL = 'public, max-age=300';

/** Computes a deterministic strong RFC 9110 ETag for a serialized JSON response payload. */
export function computeJsonEtag(payload: unknown): string {
  const serialized = JSON.stringify(payload) ?? 'null';
  const digest = createHash('sha256').update(serialized).digest('base64url');
  return `"${digest}"`;
}

/** Strips optional `W/` weak validator prefix for RFC 9110 weak comparison. */
function normalizeEntityTag(tag: string): string {
  return tag.trim().replace(/^W\//i, '');
}

/** Checks whether an HTTP `If-None-Match` header matches the current ETag. */
export function matchesIfNoneMatch(headerValue: string | string[] | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  const target = normalizeEntityTag(etag);

  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed === '*') return true;
    if (normalizeEntityTag(trimmed) === target) return true;
  }

  return false;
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

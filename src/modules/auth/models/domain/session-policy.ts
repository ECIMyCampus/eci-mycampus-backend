export const SESSION_ABSOLUTE_MAX_HOURS = 24;
export const SESSION_ABSOLUTE_MAX_SECONDS = SESSION_ABSOLUTE_MAX_HOURS * 60 * 60;
export const SESSION_ABSOLUTE_MAX_MS = SESSION_ABSOLUTE_MAX_SECONDS * 1000;

export interface SessionWindow {
  sessionStartedAt: Date;
  absoluteExpiresAt: Date;
  expiresAt: Date;
}

/**
 * Resolves a bounded sliding/renewal window that can never exceed the 24-hour
 * absolute session ceiling defined in SRS MC-ACC-RF-03A / D-43.
 */
export function resolveRefreshWindowMs(refreshWindowMs?: number): number {
  if (typeof refreshWindowMs !== 'number' || !Number.isFinite(refreshWindowMs) || refreshWindowMs <= 0) {
    return SESSION_ABSOLUTE_MAX_MS;
  }
  return Math.min(refreshWindowMs, SESSION_ABSOLUTE_MAX_MS);
}

/**
 * Computes initial session timestamps (`sessionStartedAt`, `absoluteExpiresAt` = +24h,
 * and initial `expiresAt`).
 */
export function createInitialSessionWindow(startedAt: Date, refreshWindowMs?: number): SessionWindow {
  const effectiveWindowMs = resolveRefreshWindowMs(refreshWindowMs);
  const absoluteExpiresAt = new Date(startedAt.getTime() + SESSION_ABSOLUTE_MAX_MS);
  const expiresAt = new Date(Math.min(startedAt.getTime() + effectiveWindowMs, absoluteExpiresAt.getTime()));

  return {
    sessionStartedAt: startedAt,
    absoluteExpiresAt,
    expiresAt,
  };
}

/**
 * Computes the next refresh expiration as `min(now + refreshWindowMs, absoluteExpiresAt)`,
 * preventing any refresh chain from extending a session past 24 hours.
 */
export function computeRotatedRefreshExpiration(
  now: Date,
  absoluteExpiresAt: Date,
  refreshWindowMs?: number,
): Date {
  const effectiveWindowMs = resolveRefreshWindowMs(refreshWindowMs);
  return new Date(Math.min(now.getTime() + effectiveWindowMs, absoluteExpiresAt.getTime()));
}

/**
 * Caps cookie `Max-Age` at the remaining token lifetime and never above 86,400 seconds.
 */
export function computeSessionCookieMaxAgeSeconds(expiresAt: Date, now: Date): number {
  const remainingMs = Math.max(0, expiresAt.getTime() - now.getTime());
  return Math.min(SESSION_ABSOLUTE_MAX_SECONDS, Math.floor(remainingMs / 1000));
}

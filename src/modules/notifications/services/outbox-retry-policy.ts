export const OUTBOX_BASE_BACKOFF_MS = 60_000;
export const OUTBOX_MAX_JITTER_MS = 15_000;
export const OUTBOX_MAX_BACKOFF_MS = 24 * 60 * 60 * 1_000;
export const MAX_OUTBOX_ERROR_LENGTH = 500;

export interface OutboxDeliveryErrorOptions {
  transient: boolean;
  code: string;
  statusCode?: number | null;
  retryAfterMs?: number | null;
}

/**
 * Typed external delivery error distinguishing retryable transient failures
 * (`408`, `429`, `5xx`, network/timeout) from permanent rejections (`4xx`, missing config).
 */
export class OutboxDeliveryError extends Error {
  readonly transient: boolean;
  readonly code: string;
  readonly statusCode: number | null;
  readonly retryAfterMs: number | null;

  constructor(message: string, options: OutboxDeliveryErrorOptions) {
    super(message);
    this.name = 'OutboxDeliveryError';
    this.transient = options.transient;
    this.code = options.code;
    this.statusCode = options.statusCode ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

export interface DeliveryFailureClassification {
  transient: boolean;
  code: string;
  statusCode: number | null;
  retryAfterMs: number | null;
}

/** Classifies an arbitrary delivery exception as transient (retryable) or permanent. */
export function classifyDeliveryFailure(error: unknown): DeliveryFailureClassification {
  if (error instanceof OutboxDeliveryError) {
    return {
      transient: error.transient,
      code: error.code,
      statusCode: error.statusCode,
      retryAfterMs: error.retryAfterMs,
    };
  }

  if (error && typeof error === 'object') {
    const candidate = error as {
      statusCode?: unknown;
      status?: unknown;
      code?: unknown;
      name?: unknown;
      retryAfterMs?: unknown;
    };
    const rawStatus =
      typeof candidate.statusCode === 'number'
        ? candidate.statusCode
        : typeof candidate.status === 'number'
          ? candidate.status
          : null;
    const retryAfterMs =
      typeof candidate.retryAfterMs === 'number' && Number.isFinite(candidate.retryAfterMs) && candidate.retryAfterMs > 0
        ? candidate.retryAfterMs
        : null;

    if (rawStatus !== null) {
      if (rawStatus === 408 || rawStatus === 429 || rawStatus >= 500) {
        return {
          transient: true,
          code: `HTTP_${rawStatus}`,
          statusCode: rawStatus,
          retryAfterMs,
        };
      }
      if (rawStatus >= 400 && rawStatus < 500) {
        return {
          transient: false,
          code: `HTTP_${rawStatus}`,
          statusCode: rawStatus,
          retryAfterMs: null,
        };
      }
    }

    if (candidate.name === 'AbortError' || candidate.name === 'TimeoutError') {
      return {
        transient: true,
        code: 'DELIVERY_TIMEOUT',
        statusCode: null,
        retryAfterMs: null,
      };
    }

    if (typeof candidate.code === 'string' && candidate.code.trim().length > 0) {
      return {
        transient: true,
        code: candidate.code.trim(),
        statusCode: null,
        retryAfterMs: null,
      };
    }
  }

  return {
    transient: true,
    code: 'DELIVERY_ERROR',
    statusCode: null,
    retryAfterMs: null,
  };
}

/** Strips emails, URI credentials, bearer tokens, and Resend API key prefixes before persisting or logging errors. */
export function sanitizeOutboxErrorMessage(raw: string): string {
  const redacted = raw
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/g, '$1[redacted-credentials]@')
    .replace(/([?&](?:password|token|secret|api[_-]?key)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [redacted-token]')
    .replace(/\bre_[A-Za-z0-9_]{8,}/g, '[redacted-api-key]')
    .replace(/\s+/g, ' ')
    .trim();

  if (redacted.length === 0) {
    return 'Unknown delivery error';
  }
  if (redacted.length <= MAX_OUTBOX_ERROR_LENGTH) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_OUTBOX_ERROR_LENGTH - 3)}...`;
}

export interface OutboxRetryPolicyOptions {
  baseDelayMs?: number;
  maxJitterMs?: number;
  maxBackoffMs?: number;
  random?: () => number;
}

export interface EvaluateFailureParams {
  previousRetryCount: number;
  maxRetries: number;
  error: unknown;
  fallbackMessage?: string;
  forcePermanent?: boolean;
}

export interface FailureEvaluationResult {
  newRetryCount: number;
  status: 'PENDIENTE' | 'FALLIDO';
  delayMs: number | null;
  isPermanent: boolean;
  errorCode: string;
  statusCode: number | null;
  sanitizedError: string;
}

/**
 * Single source of truth for Transactional Outbox retry backoff and permanent vs transient classification.
 *
 * Schedule anchored on post-increment `newRetryCount = previousRetryCount + 1`:
 * - 1st failure (`newRetryCount = 1`): `2^0 * 60_000 + jitter(0..15_000)` (~1 min)
 * - 2nd failure (`newRetryCount = 2`): `2^1 * 60_000 + jitter(0..15_000)` (~2 min)
 * - 3rd failure (`newRetryCount = 3`): `2^2 * 60_000 + jitter(0..15_000)` (~4 min)
 * - 4th failure (`newRetryCount = 4`): `2^3 * 60_000 + jitter(0..15_000)` (~8 min)
 * - 5th failure (`newRetryCount = 5 >= maxRetries`): terminal `FALLIDO` (`delayMs = null`)
 */
export class OutboxRetryPolicy {
  private readonly baseDelayMs: number;
  private readonly maxJitterMs: number;
  private readonly maxBackoffMs: number;
  private readonly random: () => number;

  constructor(options: OutboxRetryPolicyOptions = {}) {
    this.baseDelayMs = Math.max(1, options.baseDelayMs ?? OUTBOX_BASE_BACKOFF_MS);
    this.maxJitterMs = Math.max(0, options.maxJitterMs ?? OUTBOX_MAX_JITTER_MS);
    this.maxBackoffMs = Math.max(this.baseDelayMs, options.maxBackoffMs ?? OUTBOX_MAX_BACKOFF_MS);
    this.random = options.random ?? Math.random;
  }

  computeDelayMs(params: { newRetryCount: number; retryAfterMs?: number | null }): number {
    const exponent = Math.max(0, Math.trunc(params.newRetryCount) - 1);
    const exponentialMs = Math.min(this.maxBackoffMs, Math.pow(2, exponent) * this.baseDelayMs);
    const normalizedRandom = Math.min(1, Math.max(0, this.random()));
    // Spread uniformly across [0, maxJitterMs] inclusive when random() spans [0, 1).
    const jitterMs =
      normalizedRandom >= 1
        ? this.maxJitterMs
        : Math.min(this.maxJitterMs, Math.floor(normalizedRandom * (this.maxJitterMs + 1)));
    const delayWithJitter = Math.min(this.maxBackoffMs, exponentialMs + jitterMs);

    if (
      typeof params.retryAfterMs === 'number' &&
      Number.isFinite(params.retryAfterMs) &&
      params.retryAfterMs > 0
    ) {
      return Math.max(delayWithJitter, Math.min(this.maxBackoffMs, Math.trunc(params.retryAfterMs)));
    }

    return delayWithJitter;
  }

  evaluateFailure(params: EvaluateFailureParams): FailureEvaluationResult {
    const classification = classifyDeliveryFailure(params.error);
    const rawMessage =
      params.error instanceof Error
        ? params.error.message
        : typeof params.error === 'string'
          ? params.error
          : (params.fallbackMessage ?? 'Unknown delivery error');
    const sanitizedError = sanitizeOutboxErrorMessage(rawMessage);
    const newRetryCount = Math.max(0, Math.trunc(params.previousRetryCount)) + 1;
    const isPermanent = Boolean(params.forcePermanent) || !classification.transient;
    const isTerminal = isPermanent || newRetryCount >= params.maxRetries;

    return {
      newRetryCount,
      status: isTerminal ? 'FALLIDO' : 'PENDIENTE',
      delayMs: isTerminal
        ? null
        : this.computeDelayMs({ newRetryCount, retryAfterMs: classification.retryAfterMs }),
      isPermanent,
      errorCode: classification.code,
      statusCode: classification.statusCode,
      sanitizedError,
    };
  }
}

import { describe, expect, it } from 'vitest';
import {
  OutboxDeliveryError,
  OutboxRetryPolicy,
  classifyDeliveryFailure,
  sanitizeOutboxErrorMessage,
} from '../../../src/modules/notifications/services/outbox-retry-policy';

describe('OutboxRetryPolicy & Error Classification (PR-3.4)', () => {
  it('calculates unambiguous backoff on newRetryCount = previousRetryCount + 1 with maximum 5 attempts', () => {
    const policyMinJitter = new OutboxRetryPolicy({ random: () => 0 });
    const policyMaxJitter = new OutboxRetryPolicy({ random: () => 0.999999 });

    // First failure -> newRetryCount = 1 (~1 min: 60_000..75_000 ms)
    const f1Min = policyMinJitter.evaluateFailure({ previousRetryCount: 0, maxRetries: 5, error: new Error('503') });
    const f1Max = policyMaxJitter.evaluateFailure({ previousRetryCount: 0, maxRetries: 5, error: new Error('503') });
    expect(f1Min).toMatchObject({ newRetryCount: 1, status: 'PENDIENTE', delayMs: 60_000, isPermanent: false });
    expect(f1Max).toMatchObject({ newRetryCount: 1, status: 'PENDIENTE', delayMs: 75_000, isPermanent: false });

    // Second failure -> newRetryCount = 2 (~2 min: 120_000..135_000 ms)
    const f2Min = policyMinJitter.evaluateFailure({ previousRetryCount: 1, maxRetries: 5, error: new Error('503') });
    const f2Max = policyMaxJitter.evaluateFailure({ previousRetryCount: 1, maxRetries: 5, error: new Error('503') });
    expect(f2Min).toMatchObject({ newRetryCount: 2, status: 'PENDIENTE', delayMs: 120_000 });
    expect(f2Max).toMatchObject({ newRetryCount: 2, status: 'PENDIENTE', delayMs: 135_000 });

    // Third failure -> newRetryCount = 3 (~4 min: 240_000..255_000 ms)
    const f3Min = policyMinJitter.evaluateFailure({ previousRetryCount: 2, maxRetries: 5, error: new Error('503') });
    const f3Max = policyMaxJitter.evaluateFailure({ previousRetryCount: 2, maxRetries: 5, error: new Error('503') });
    expect(f3Min).toMatchObject({ newRetryCount: 3, status: 'PENDIENTE', delayMs: 240_000 });
    expect(f3Max).toMatchObject({ newRetryCount: 3, status: 'PENDIENTE', delayMs: 255_000 });

    // Fourth failure -> newRetryCount = 4 (~8 min: 480_000..495_000 ms)
    const f4Min = policyMinJitter.evaluateFailure({ previousRetryCount: 3, maxRetries: 5, error: new Error('503') });
    const f4Max = policyMaxJitter.evaluateFailure({ previousRetryCount: 3, maxRetries: 5, error: new Error('503') });
    expect(f4Min).toMatchObject({ newRetryCount: 4, status: 'PENDIENTE', delayMs: 480_000 });
    expect(f4Max).toMatchObject({ newRetryCount: 4, status: 'PENDIENTE', delayMs: 495_000 });

    // Fifth failure -> newRetryCount = 5 >= maxRetries (5) -> terminal FALLIDO with no further retry
    const f5 = policyMinJitter.evaluateFailure({ previousRetryCount: 4, maxRetries: 5, error: new Error('503') });
    expect(f5).toMatchObject({ newRetryCount: 5, status: 'FALLIDO', delayMs: null, isPermanent: false });

    // If maxRetries > 5, fifth failure corresponds to 16 min (960_000 ms base)
    const f5Extended = policyMinJitter.evaluateFailure({ previousRetryCount: 4, maxRetries: 6, error: new Error('503') });
    expect(f5Extended).toMatchObject({ newRetryCount: 5, status: 'PENDIENTE', delayMs: 960_000 });
  });

  it('honors HTTP 429 Retry-After when greater than calculated backoff', () => {
    const policy = new OutboxRetryPolicy({ random: () => 0 });
    const rateLimitErr = new OutboxDeliveryError('Too many requests', {
      transient: true,
      code: 'RESEND_HTTP_429',
      statusCode: 429,
      retryAfterMs: 180_000,
    });
    const res = policy.evaluateFailure({ previousRetryCount: 0, maxRetries: 5, error: rateLimitErr });
    expect(res).toMatchObject({
      newRetryCount: 1,
      status: 'PENDIENTE',
      delayMs: 180_000,
      statusCode: 429,
      isPermanent: false,
    });
  });

  it('classifies permanent errors (4xx except 408/429) vs transient errors and forces immediate FALLIDO', () => {
    const policy = new OutboxRetryPolicy({ random: () => 0 });

    for (const statusCode of [400, 401, 403, 404, 422]) {
      const classified = classifyDeliveryFailure({ statusCode });
      expect(classified.transient).toBe(false);

      const evaluated = policy.evaluateFailure({
        previousRetryCount: 0,
        maxRetries: 5,
        error: new OutboxDeliveryError(`HTTP ${statusCode}`, { transient: false, code: `HTTP_${statusCode}`, statusCode }),
      });
      expect(evaluated).toMatchObject({ newRetryCount: 1, status: 'FALLIDO', delayMs: null, isPermanent: true });
    }

    for (const statusCode of [408, 429, 500, 502, 503, 504]) {
      expect(classifyDeliveryFailure({ statusCode }).transient).toBe(true);
    }

    expect(classifyDeliveryFailure({ name: 'AbortError' }).transient).toBe(true);
    expect(classifyDeliveryFailure({ name: 'TimeoutError' }).transient).toBe(true);
    expect(classifyDeliveryFailure({ code: 'ECONNRESET' }).transient).toBe(true);
    expect(classifyDeliveryFailure(new Error('Generic error')).transient).toBe(true);
  });

  it('sanitizes PII, emails, Bearer tokens, and Resend API keys from error messages', () => {
    const raw =
      'Failed to send to alice.smith@escuelaing.edu.co using Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig and re_secret_key_123456789';
    const sanitized = sanitizeOutboxErrorMessage(raw);
    expect(sanitized).not.toContain('alice.smith@escuelaing.edu.co');
    expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(sanitized).not.toContain('re_secret_key_123456789');
    expect(sanitized).toContain('[redacted-email]');
    expect(sanitized).toContain('[redacted-token]');
    expect(sanitized).toContain('[redacted-api-key]');

    expect(sanitizeOutboxErrorMessage('   ')).toBe('Unknown delivery error');
    expect(sanitizeOutboxErrorMessage('x'.repeat(600))).toHaveLength(500);
  });
});

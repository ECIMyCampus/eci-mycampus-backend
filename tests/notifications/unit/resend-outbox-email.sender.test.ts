import { describe, expect, it, vi } from 'vitest';
import {
  ConsoleOutboxEmailSender,
  DEFAULT_RESEND_TIMEOUT_MS,
  RESEND_IDEMPOTENCY_TTL_MS,
  RESEND_MAX_IDEMPOTENCY_KEY_LENGTH,
  ResendOutboxEmailSender,
  UnconfiguredProductionEmailSender,
  isWithinResendIdempotencyTtl,
  normalizeProviderIdempotencyKey,
  sanitizeEmailHtml,
  type ResendEmailsClient,
} from '../../../src/modules/notifications';
import { OutboxDeliveryError } from '../../../src/modules/notifications/services/outbox-retry-policy';
import { resolveOutboxEmailSender } from '../../../src/container';
import type { AppLogger } from '../../../src/shared/utils/logger';

function createSpyLogger(): { logger: AppLogger; entries: Array<{ level: string; obj: object; msg?: string }> } {
  const entries: Array<{ level: string; obj: object; msg?: string }> = [];
  return {
    entries,
    logger: {
      info: (obj, msg) => entries.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => entries.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => entries.push({ level: 'error', obj, msg }),
    },
  };
}

describe('Outbox Email Senders & Container Wiring (PR-3.4)', () => {
  it('envía vía Resend con Idempotency-Key y escapa HTML básico sin errores', async () => {
    const calls: Array<{ payload: unknown; options: unknown }> = [];
    const client: ResendEmailsClient = {
      emails: {
        send: async (payload, options) => {
          calls.push({ payload, options });
          return { data: { id: 're_email_123' }, error: null, headers: {} };
        },
      },
    };

    const sender = new ResendOutboxEmailSender('re_test_key', 'ECI <no-reply@ecimycampus.dev>', {
      sendTimeoutMs: 2_000,
      client,
    });
    const controller = new AbortController();
    await sender.send('persona@escuelaing.edu.co', 'Confirmación', 'Hola <script>alert(1)</script>', {
      outboxId: 'out-1',
      eventType: 'REGISTRATION_CONFIRMED',
      idempotencyKey: 'mc:v1:REGISTRATION_CONFIRMED:reg-1:u1:c1',
      traceparent: null,
      signal: controller.signal,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].payload).toEqual({
      from: 'ECI <no-reply@ecimycampus.dev>',
      to: 'persona@escuelaing.edu.co',
      subject: 'Confirmación',
      html: '<p>Hola &lt;script&gt;alert(1)&lt;/script&gt;</p>',
    });
    expect(calls[0].options).toMatchObject({
      idempotencyKey: 'mc:v1:REGISTRATION_CONFIRMED:reg-1:u1:c1',
    });
  });

  it('clasifica timeouts de fetch capturados internamente por Resend SDK como DELIVERY_TIMEOUT transitorio', async () => {
    const slowClient: ResendEmailsClient = {
      emails: {
        send: (_payload, options) =>
          new Promise((resolve) => {
            options?.signal?.addEventListener(
              'abort',
              () => {
                // Emula el catch interno del SDK Resend que retorna `{ error: { statusCode: null, name: 'application_error' } }`.
                resolve({
                  data: null,
                  error: {
                    name: 'application_error',
                    statusCode: null,
                    message: 'Unable to fetch data. The request could not be resolved.',
                  },
                  headers: null,
                });
              },
              { once: true },
            );
          }),
      },
    };

    const sender = new ResendOutboxEmailSender('re_test_key', 'no-reply@ecimycampus.dev', {
      sendTimeoutMs: 100,
      client: slowClient,
    });

    let caught: unknown;
    try {
      await sender.send('persona@escuelaing.edu.co', 'Asunto', 'Cuerpo');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OutboxDeliveryError);
    expect(caught).toMatchObject({ transient: true, code: 'DELIVERY_TIMEOUT', statusCode: null });
  });

  it('distingue 4xx permanentes de 429 (con Retry-After) y 5xx transitorios en ResendOutboxEmailSender', async () => {
    const makeSenderWithError = (error: { message: string; statusCode: number | null; name: string }, headers?: Record<string, string>) =>
      new ResendOutboxEmailSender('re_test_key', 'no-reply@ecimycampus.dev', {
        client: {
          emails: {
            send: async () => ({ data: null, error, headers: headers ?? null }),
          },
        },
      });

    await expect(
      makeSenderWithError({ message: 'Invalid domain for user@mail.escuelaing.edu.co', statusCode: 422, name: 'validation_error' }).send(
        'user@mail.escuelaing.edu.co',
        'S',
        'B',
      ),
    ).rejects.toMatchObject({ transient: false, statusCode: 422, code: 'RESEND_HTTP_422' });

    let rateLimitErr: unknown;
    try {
      await makeSenderWithError(
        { message: 'Rate limit exceeded', statusCode: 429, name: 'rate_limit_exceeded' },
        { 'Retry-After': '90' },
      ).send('user@mail.escuelaing.edu.co', 'S', 'B');
    } catch (err) {
      rateLimitErr = err;
    }
    expect(rateLimitErr).toMatchObject({
      transient: true,
      statusCode: 429,
      retryAfterMs: 90_000,
      code: 'RESEND_HTTP_429',
    });

    await expect(
      makeSenderWithError({ message: 'Internal failure', statusCode: 503, name: 'internal_server_error' }).send(
        'user@mail.escuelaing.edu.co',
        'S',
        'B',
      ),
    ).rejects.toMatchObject({ transient: true, statusCode: 503, code: 'RESEND_HTTP_503' });
  });

  it('resuelve adaptador por entorno: prod sin clave falla explícito (nunca consola), dev sin clave usa ConsoleOutboxEmailSender sin PII', async () => {
    const { logger: devLogger, entries: devLogs } = createSpyLogger();
    const devSender = resolveOutboxEmailSender(
      { nodeEnv: 'development', emailFrom: 'no-reply@ecimycampus.dev', resendApiKey: undefined },
      devLogger,
    );
    expect(devSender).toBeInstanceOf(ConsoleOutboxEmailSender);

    await devSender.send('secreto@mail.escuelaing.edu.co', 'Código', 'Tu código es 123456', {
      outboxId: 'out-dev-1',
      eventType: 'EMAIL_VERIFICATION',
      idempotencyKey: 'mc:v1:EMAIL_VERIFICATION:u1:u1:register',
      traceparent: '00-abc-def-01',
      signal: new AbortController().signal,
    });
    const serializedDevLogs = JSON.stringify(devLogs);
    expect(serializedDevLogs).not.toContain('secreto@mail.escuelaing.edu.co');
    expect(serializedDevLogs).not.toContain('123456');
    expect(serializedDevLogs).toContain('out-dev-1');

    const { logger: prodLogger, entries: prodLogs } = createSpyLogger();
    const prodSenderNoKey = resolveOutboxEmailSender(
      { nodeEnv: 'production', emailFrom: 'no-reply@ecimycampus.dev', resendApiKey: undefined },
      prodLogger,
    );
    expect(prodSenderNoKey).toBeInstanceOf(UnconfiguredProductionEmailSender);
    expect(prodLogs.some((e) => e.level === 'error')).toBe(true);
    await expect(prodSenderNoKey.send('persona@escuelaing.edu.co', 'Asunto', 'Cuerpo')).rejects.toMatchObject({
      transient: false,
      code: 'PROVIDER_NOT_CONFIGURED',
    });

    const { logger: prodWithKeyLogger } = createSpyLogger();
    const prodSenderWithKey = resolveOutboxEmailSender(
      { nodeEnv: 'production', emailFrom: 'no-reply@ecimycampus.dev', resendApiKey: 're_prod_secret_123' },
      prodWithKeyLogger,
    );
    expect(prodSenderWithKey).toBeInstanceOf(ResendOutboxEmailSender);
  });

  it('PR-3.5: normaliza Idempotency-Key > 256 chars, valida ventana TTL 24h, parsea Retry-After fecha HTTP y clasifica rechazos directos', async () => {
    const oversizedKey = `mc:v1:EVENT_RESCHEDULED:${'x'.repeat(300)}`;
    const normalizedKey = normalizeProviderIdempotencyKey(oversizedKey)!;
    expect(normalizedKey.length).toBeLessThanOrEqual(RESEND_MAX_IDEMPOTENCY_KEY_LENGTH);
    expect(normalizedKey).toMatch(/^mc:v1:sha256:[a-f0-9]{64}$/);
    expect(normalizeProviderIdempotencyKey(oversizedKey)).toBe(normalizedKey);
    expect(normalizeProviderIdempotencyKey('mc:v1:short-key')).toBe('mc:v1:short-key');

    const nowMs = Date.parse('2026-12-16T12:00:00.000Z');
    expect(isWithinResendIdempotencyTtl(new Date(nowMs - RESEND_IDEMPOTENCY_TTL_MS), nowMs)).toBe(true);
    expect(isWithinResendIdempotencyTtl(new Date(nowMs - RESEND_IDEMPOTENCY_TTL_MS - 1), nowMs)).toBe(false);

    // 1. Key > 256 chars se compacta antes de enviarse al SDK Resend
    const sentOptions: unknown[] = [];
    const okSender = new ResendOutboxEmailSender('re_test_key', 'no-reply@ecimycampus.dev', {
      client: {
        emails: {
          send: async (_p, opts) => {
            sentOptions.push(opts);
            return { data: { id: 're_ok' }, error: null, headers: null };
          },
        },
      },
    });
    await okSender.send('u@escuelaing.edu.co', 'S', "Línea 1 'ok'\nLínea 2", {
      outboxId: 'out-long',
      eventType: 'EVENT_RESCHEDULED',
      idempotencyKey: oversizedKey,
      traceparent: null,
      signal: new AbortController().signal,
    });
    expect(sentOptions[0]).toMatchObject({ idempotencyKey: normalizedKey });

    // 2. Retry-After como HTTP-date calculado contra el reloj inyectado
    const fixedNow = Date.parse('2026-12-16T12:00:00.000Z');
    const httpDateSender = new ResendOutboxEmailSender('re_test_key', 'no-reply@ecimycampus.dev', {
      clock: () => fixedNow,
      client: {
        emails: {
          send: async () => ({
            data: null,
            error: { name: 'rate_limit_exceeded', statusCode: 429, message: 'Slow down' },
            headers: { 'Retry-After': 'Wed, 16 Dec 2026 12:02:00 GMT' },
          }),
        },
      },
    });
    await expect(httpDateSender.send('u@escuelaing.edu.co', 'S', 'B')).rejects.toMatchObject({
      transient: true,
      statusCode: 429,
      retryAfterMs: 120_000,
    });

    // 3. Rechazos directos de promesa: timeout, aborto por shutdown y error de transporte
    const timeoutRejectSender = new ResendOutboxEmailSender('re_test_key', 'no-reply@ecimycampus.dev', {
      sendTimeoutMs: 100,
      client: {
        emails: {
          send: (_p, opts) =>
            new Promise((_res, reject) => {
              opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            }),
        },
      },
    });
    await expect(timeoutRejectSender.send('u@escuelaing.edu.co', 'S', 'B')).rejects.toMatchObject({
      transient: true,
      code: 'DELIVERY_TIMEOUT',
    });

    const shutdownCtrl = new AbortController();
    const shutdownRejectSender = new ResendOutboxEmailSender('re_test_key', 'no-reply@ecimycampus.dev', {
      sendTimeoutMs: 5_000,
      client: {
        emails: {
          send: (_p, opts) =>
            new Promise((_res, reject) => {
              opts?.signal?.addEventListener('abort', () => reject(new Error('shutdown')), { once: true });
            }),
        },
      },
    });
    const pAbort = shutdownRejectSender.send('u@escuelaing.edu.co', 'S', 'B', {
      outboxId: 'out-ab',
      eventType: 'EVENT_CANCELLED',
      idempotencyKey: 'k-ab',
      traceparent: null,
      signal: shutdownCtrl.signal,
    });
    shutdownCtrl.abort();
    await expect(pAbort).rejects.toMatchObject({ transient: true, code: 'DELIVERY_ABORTED' });

    const netRejectSender = new ResendOutboxEmailSender('re_test_key', 'no-reply@ecimycampus.dev', {
      client: {
        emails: {
          send: async () => {
            throw new Error('ECONNREFUSED user@escuelaing.edu.co');
          },
        },
      },
    });
    await expect(netRejectSender.send('u@escuelaing.edu.co', 'S', 'B')).rejects.toMatchObject({
      transient: true,
      code: 'DELIVERY_TRANSPORT_ERROR',
      message: 'ECONNREFUSED [redacted-email]',
    });
  });

  it('PR-3.5: aplica timeout exacto de 5.000 ms por defecto sin signal externo e integra TTL 24h sin bloquear esenciales', async () => {
    // 1. Timeout exacto de 5.000 ms (incluso cuando se solicita un timeout mayor y sin AbortSignal externo)
    vi.useFakeTimers();
    try {
      const senderDefaultTimeout = new ResendOutboxEmailSender('re_test_key', 'no-reply@ecimycampus.dev', {
        sendTimeoutMs: 12_000,
        client: {
          emails: {
            send: (_p, opts) =>
              new Promise((_resolve, reject) => {
                opts?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
              }),
          },
        },
      });

      let settled = false;
      const pending = senderDefaultTimeout
        .send('persona@escuelaing.edu.co', 'Asunto', 'Cuerpo')
        .catch((err) => {
          settled = true;
          return err;
        });

      await vi.advanceTimersByTimeAsync(DEFAULT_RESEND_TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const err = await pending;
      expect(settled).toBe(true);
      expect(err).toMatchObject({
        transient: true,
        code: 'DELIVERY_TIMEOUT',
        statusCode: null,
      });
    } finally {
      vi.useRealTimers();
    }

    // 2. Registro fuera del TTL de 24 h: registra advertencia sin PII, conserva la misma Idempotency-Key y NO bloquea envío
    const nowMs = Date.parse('2026-12-16T12:00:00.000Z');
    const expiredCreatedAt = new Date(nowMs - RESEND_IDEMPOTENCY_TTL_MS - 60_000);
    const { logger: ttlLogger, entries: ttlLogs } = createSpyLogger();
    const ttlCalls: Array<{ options: unknown }> = [];

    const ttlSender = new ResendOutboxEmailSender('re_test_key', 'no-reply@ecimycampus.dev', {
      clock: () => nowMs,
      logger: ttlLogger,
      client: {
        emails: {
          send: async (_p, opts) => {
            ttlCalls.push({ options: opts });
            return { data: { id: 're_after_ttl' }, error: null, headers: null };
          },
        },
      },
    });

    await ttlSender.send('esencial@mail.escuelaing.edu.co', 'Evento cancelado', 'Cancelación urgente', {
      outboxId: 'out-expired-ttl',
      eventType: 'EVENT_CANCELLED',
      idempotencyKey: 'mc:v1:EVENT_CANCELLED:ev-1:u-1:terminal',
      traceparent: null,
      createdAt: expiredCreatedAt,
      signal: new AbortController().signal,
    });

    expect(ttlCalls).toHaveLength(1);
    expect(ttlCalls[0]!.options).toMatchObject({
      idempotencyKey: 'mc:v1:EVENT_CANCELLED:ev-1:u-1:terminal',
    });
    const warnLog = ttlLogs.find((e) => e.level === 'warn');
    expect(warnLog).toBeDefined();
    expect(warnLog!.obj).toMatchObject({
      outboxId: 'out-expired-ttl',
      eventType: 'EVENT_CANCELLED',
      idempotencyTtlExpired: true,
      outcome: 'idempotency_ttl_expired',
    });
    expect(JSON.stringify(warnLog)).not.toContain('esencial@mail.escuelaing.edu.co');

    // 3. sanitizeEmailHtml basado en parser + allowlist bloquea entidades con nombre, URI schemes y srcset conservando HTML legítimo
    expect(
      sanitizeEmailHtml(
        '<p>Hola <strong>ECI</strong><br />&lt;tag&gt; <a href="https://mycampus.escuelaing.edu.co/events/1">Evento</a></p>' +
          '<img src="https://mycampus.escuelaing.edu.co/poster.jpg" srcset="javascript:alert(1) 2x" onerror="alert(2)" alt="Afiche">' +
          '<a href="javascript&colon;alert(1)">Colon</a>' +
          '<a href="javascript&Tab;:alert(2)">Tab</a>' +
          '<a href="java&#x09;script:alert(3)">Hex</a>' +
          '<a href="  vbscript:msgbox(1)">Vbs</a>' +
          '<a href="data:text/html,<script>alert(4)</script>">Data</a>' +
          '<a href="//evil.example/phish">ProtoRel</a>' +
          '<form action="https://evil.example/steal"><button formaction="javascript:alert(5)">Enviar</button></form>' +
          '<svg onload="alert(6)"><circle/></svg><script>alert(7)</script>',
      ),
    ).toBe(
      '<p>Hola <strong>ECI</strong><br />&lt;tag&gt; <a href="https://mycampus.escuelaing.edu.co/events/1">Evento</a></p>' +
        '<img src="https://mycampus.escuelaing.edu.co/poster.jpg" alt="Afiche" />' +
        '<a>Colon</a><a>Tab</a><a>Hex</a><a>Vbs</a><a>Data</a><a>ProtoRel</a>Enviar',
    );
  });
});

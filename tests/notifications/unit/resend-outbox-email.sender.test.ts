import { describe, expect, it } from 'vitest';
import {
  ConsoleOutboxEmailSender,
  ResendOutboxEmailSender,
  UnconfiguredProductionEmailSender,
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
});

import { Resend } from 'resend';
import type { IOutboxEmailSender, OutboxSendContext } from '../services/outbox-processor.service';
import { OutboxDeliveryError, sanitizeOutboxErrorMessage } from '../services/outbox-retry-policy';

export const DEFAULT_RESEND_TIMEOUT_MS = 5_000;

export interface ResendSendPayload {
  from: string;
  to: string;
  subject: string;
  html: string;
}

export interface ResendSendRequestOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface ResendSendResult {
  data: { id: string } | null;
  error: {
    message: string;
    statusCode: number | null;
    name: string;
  } | null;
  headers?: Record<string, string> | null;
}

export interface ResendEmailsClient {
  emails: {
    send(payload: ResendSendPayload, options?: ResendSendRequestOptions): Promise<ResendSendResult>;
  };
}

export interface ResendOutboxEmailSenderOptions {
  sendTimeoutMs?: number;
  client?: ResendEmailsClient;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseRetryAfterMs(headers: Record<string, string> | null | undefined, nowMs = Date.now()): number | null {
  if (!headers) return null;
  const rawKey = Object.keys(headers).find((k) => k.toLowerCase() === 'retry-after');
  const rawValue = rawKey ? headers[rawKey]?.trim() : undefined;
  if (!rawValue) return null;

  if (/^\d+$/.test(rawValue)) {
    const seconds = Number.parseInt(rawValue, 10);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : null;
  }

  const parsedDateMs = Date.parse(rawValue);
  if (Number.isFinite(parsedDateMs) && parsedDateMs > nowMs) {
    return parsedDateMs - nowMs;
  }
  return null;
}

function createLinkedSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): {
  signal: AbortSignal;
  timeoutController: AbortController;
  cleanup: () => void;
} {
  const timeoutController = new AbortController();
  const combinedController = new AbortController();

  const onExternalAbort = () => {
    combinedController.abort(externalSignal?.reason ?? new Error('Delivery aborted'));
  };

  if (externalSignal?.aborted) {
    combinedController.abort(externalSignal.reason ?? new Error('Delivery aborted'));
  } else if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    const timeoutErr = new Error(`Resend HTTP request timed out after ${timeoutMs} ms`);
    timeoutErr.name = 'TimeoutError';
    timeoutController.abort(timeoutErr);
    combinedController.abort(timeoutErr);
  }, timeoutMs);

  return {
    signal: combinedController.signal,
    timeoutController,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

/**
 * Outbox-scoped Resend delivery adapter enforcing strict HTTP timeout (`<= 5 s`),
 * provider `Idempotency-Key`, and permanent vs transient failure classification (`MC-RNF-13`).
 */
export class ResendOutboxEmailSender implements IOutboxEmailSender {
  private readonly client: ResendEmailsClient;
  private readonly sendTimeoutMs: number;

  constructor(
    apiKey: string,
    private readonly from: string,
    options: ResendOutboxEmailSenderOptions = {},
  ) {
    this.sendTimeoutMs = Math.max(100, Math.min(DEFAULT_RESEND_TIMEOUT_MS, Math.trunc(options.sendTimeoutMs ?? DEFAULT_RESEND_TIMEOUT_MS)));
    this.client = options.client ?? (new Resend(apiKey) as unknown as ResendEmailsClient);
  }

  async send(to: string, subject: string, body: string, context?: OutboxSendContext): Promise<void> {
    const idempotencyKey =
      context?.idempotencyKey?.trim() || (context?.outboxId ? `outbox:${context.outboxId}` : undefined);
    const linked = createLinkedSignal(this.sendTimeoutMs, context?.signal);

    let result: ResendSendResult;
    try {
      result = await this.client.emails.send(
        {
          from: this.from,
          to,
          subject,
          html: `<p>${escapeHtml(body)}</p>`,
        },
        {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          signal: linked.signal,
        },
      );
    } catch (err: unknown) {
      if (linked.timeoutController.signal.aborted) {
        throw new OutboxDeliveryError(`Resend request timed out after ${this.sendTimeoutMs} ms`, {
          transient: true,
          code: 'DELIVERY_TIMEOUT',
          statusCode: null,
        });
      }
      if (context?.signal?.aborted) {
        throw new OutboxDeliveryError('Resend request aborted during worker shutdown', {
          transient: true,
          code: 'DELIVERY_ABORTED',
          statusCode: null,
        });
      }
      throw new OutboxDeliveryError(
        sanitizeOutboxErrorMessage(err instanceof Error ? err.message : 'Resend transport failure'),
        {
          transient: true,
          code: 'DELIVERY_TRANSPORT_ERROR',
          statusCode: null,
        },
      );
    } finally {
      linked.cleanup();
    }

    // Resend SDK catches fetch AbortError internally and returns `{ error: { statusCode: null } }`.
    if (linked.timeoutController.signal.aborted) {
      throw new OutboxDeliveryError(`Resend request timed out after ${this.sendTimeoutMs} ms`, {
        transient: true,
        code: 'DELIVERY_TIMEOUT',
        statusCode: null,
      });
    }
    if (context?.signal?.aborted && result.error) {
      throw new OutboxDeliveryError('Resend request aborted during worker shutdown', {
        transient: true,
        code: 'DELIVERY_ABORTED',
        statusCode: null,
      });
    }

    if (result.error) {
      const statusCode = typeof result.error.statusCode === 'number' ? result.error.statusCode : null;
      const isTransient = statusCode === null || statusCode === 408 || statusCode === 429 || statusCode >= 500;
      const retryAfterMs = statusCode === 429 ? parseRetryAfterMs(result.headers) : null;
      const sanitized = sanitizeOutboxErrorMessage(
        `Resend rejected email delivery (${result.error.name || 'error'}): ${result.error.message}`,
      );

      throw new OutboxDeliveryError(sanitized, {
        transient: isTransient,
        code: statusCode !== null ? `RESEND_HTTP_${statusCode}` : `RESEND_${result.error.name || 'ERROR'}`,
        statusCode,
        retryAfterMs,
      });
    }
  }
}

import type { AppLogger } from '../../../shared/utils/logger';
import type { IOutboxEmailSender, OutboxSendContext } from '../services/outbox-processor.service';
import { OutboxDeliveryError } from '../services/outbox-retry-policy';

/**
 * Explicit development/test email sink when `RESEND_API_KEY` is intentionally unconfigured locally.
 * Logs only non-PII outbox metadata (`outboxId`, `eventType`, `traceparent`).
 */
export class ConsoleOutboxEmailSender implements IOutboxEmailSender {
  constructor(private readonly logger: AppLogger) {}

  async send(_to: string, _subject: string, _body: string, context?: OutboxSendContext): Promise<void> {
    this.logger.info(
      {
        outboxId: context?.outboxId ?? null,
        eventType: context?.eventType ?? 'GENERIC_NOTIFICATION',
        channel: 'EMAIL',
        simulated: true,
        traceparent: context?.traceparent ?? null,
      },
      'Simulated email dispatch in non-production mode (no RESEND_API_KEY configured)',
    );
  }
}

/**
 * Production fail-closed guard injected when `NODE_ENV=production` runs without `RESEND_API_KEY`.
 * Rejects email deliveries explicitly so records never mark `ENVIADO` silently or log to console.
 */
export class UnconfiguredProductionEmailSender implements IOutboxEmailSender {
  async send(_to: string, _subject: string, _body: string, _context?: OutboxSendContext): Promise<void> {
    throw new OutboxDeliveryError(
      'Email delivery provider is not configured in production (missing RESEND_API_KEY)',
      {
        transient: false,
        code: 'PROVIDER_NOT_CONFIGURED',
        statusCode: null,
      },
    );
  }
}

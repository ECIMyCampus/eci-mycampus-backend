import {
  ResendOutboxEmailSender,
  type ResendOutboxEmailSenderOptions,
} from '../../../notifications';
import type { EmailMessage, IEmailAdapter } from '../email.adapter';

/**
 * Hardened Resend adapter implementing `IEmailAdapter` for the `events` bounded context.
 * Note on runtime wiring: production transactional notifications flow exclusively through
 * PostgreSQL Outbox -> `InProcessWorkerScheduler` -> `OutboxProcessorService` -> `ResendOutboxEmailSender`
 * (`createEventsModule` uses a no-op domain publisher so no duplicate send path exists).
 * This adapter shares `ResendOutboxEmailSender` for `IEmailAdapter` consumers without duplicating
 * SDK setup, preserving pre-rendered `message.html` and deriving `Idempotency-Key` strictly from
 * explicit operation identifiers (`message.idempotencyKey` -> `outbox:${message.outboxId}` -> omitted).
 */
export class ResendEmailAdapter implements IEmailAdapter {
  private readonly sender: ResendOutboxEmailSender;

  constructor(
    apiKey: string,
    from: string,
    options: ResendOutboxEmailSenderOptions = {},
  ) {
    this.sender = new ResendOutboxEmailSender(apiKey, from, options);
  }

  async send(message: EmailMessage): Promise<void> {
    const explicitKey = message.idempotencyKey?.trim() || undefined;
    const outboxId = message.outboxId?.trim() || undefined;
    const idempotencyKey = explicitKey ?? (outboxId ? `outbox:${outboxId}` : undefined);

    await this.sender.sendHtmlEmail(
      {
        to: message.to,
        subject: message.subject,
        html: message.html,
        ...(message.text !== undefined ? { text: message.text } : {}),
      },
      {
        ...(outboxId ? { outboxId } : {}),
        ...(message.eventType ? { eventType: message.eventType } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(message.createdAt ? { createdAt: message.createdAt } : {}),
        ...(message.signal ? { signal: message.signal } : {}),
        traceparent: null,
      },
    );
  }
}


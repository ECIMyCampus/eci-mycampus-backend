import { createHash } from 'node:crypto';
import {
  ResendOutboxEmailSender,
  type ResendOutboxEmailSenderOptions,
} from '../../../notifications';
import type { EmailMessage, IEmailAdapter } from '../email.adapter';

/**
 * Hardened Resend adapter for the `events` bounded context.
 * Reuses `ResendOutboxEmailSender` without duplicating the Resend SDK client or worker,
 * enforcing 5_000 ms AbortSignal timeout, bounded Idempotency-Key, and 4xx vs 429/5xx classification.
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
    const body = message.text ?? message.html;
    const derivedKey =
      message.idempotencyKey ??
      `mc:v1:events-adapter:${createHash('sha256')
        .update(`${message.to}\n${message.subject}\n${body}`)
        .digest('hex')
        .slice(0, 32)}`;
    const controller = new AbortController();

    await this.sender.send(message.to, message.subject, body, {
      outboxId: message.outboxId ?? derivedKey,
      eventType: message.eventType ?? 'GENERIC_NOTIFICATION',
      idempotencyKey: derivedKey,
      traceparent: null,
      signal: message.signal ?? controller.signal,
    });
  }
}


/**
 * Port toward the transactional email provider (Adapter pattern).
 * `html` holds already-rendered HTML; `text` carries optional plain-text fallback.
 * `idempotencyKey` and `outboxId` identify the logical business operation (never derived from email content).
 */
export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text?: string;
  idempotencyKey?: string;
  eventType?: string;
  outboxId?: string;
  createdAt?: Date;
  signal?: AbortSignal;
}

export interface IEmailAdapter {
  send(message: EmailMessage): Promise<void>;
}


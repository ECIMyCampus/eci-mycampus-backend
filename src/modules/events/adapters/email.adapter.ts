/** Puerto hacia el proveedor de correo transaccional (Adapter pattern). */
export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text?: string;
  idempotencyKey?: string;
  eventType?: string;
  outboxId?: string;
  signal?: AbortSignal;
}

export interface IEmailAdapter {
  send(message: EmailMessage): Promise<void>;
}


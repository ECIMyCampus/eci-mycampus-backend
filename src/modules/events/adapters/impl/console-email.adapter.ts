import type { AppLogger } from '../../../../shared/utils/logger';
import type { EmailMessage, IEmailAdapter } from '../email.adapter';

/** Deterministic adapter for local development and tests: logs outbound emails without sending. */
export class ConsoleEmailAdapter implements IEmailAdapter {
  constructor(private readonly logger: AppLogger) {}

  async send(message: EmailMessage): Promise<void> {
    this.logger.info({ to: message.to, subject: message.subject }, '[email:dev] Simulated email');
  }
}


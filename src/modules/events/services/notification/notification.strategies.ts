import type { IEmailAdapter } from '../../adapters/email.adapter';
import type { AppLogger } from '../../../../shared/utils/logger';
import type { INotificationStrategy, Notification } from './notification.strategy';

export class EmailNotificationStrategy implements INotificationStrategy {
  readonly channel = 'EMAIL' as const;

  constructor(private readonly emailAdapter: IEmailAdapter) {}

  async send(notification: Notification): Promise<void> {
    await this.emailAdapter.send({
      to: notification.recipient,
      subject: notification.subject,
      html: `<p>${escapeHtml(notification.body)}</p>`,
    });
  }
}

/**
 * Fallback channel while auth does not expose email lookup by userId.
 * Writes structured notification traceability logs.
 */
export class LogNotificationStrategy implements INotificationStrategy {
  readonly channel = 'LOG' as const;

  constructor(private readonly logger: AppLogger) {}

  async send(notification: Notification): Promise<void> {
    this.logger.info(
      { recipient: notification.recipient, subject: notification.subject },
      `[notification] ${notification.body}`,
    );
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}


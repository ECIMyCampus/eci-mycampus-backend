export type NotificationChannel = 'EMAIL' | 'LOG';

export interface Notification {
  channel: NotificationChannel;
  /** Email address (EMAIL channel) or userId (LOG channel). */
  recipient: string;
  subject: string;
  body: string;
}

/** Strategy: each channel implements how to dispatch a notification. */
export interface INotificationStrategy {
  readonly channel: NotificationChannel;
  send(notification: Notification): Promise<void>;
}


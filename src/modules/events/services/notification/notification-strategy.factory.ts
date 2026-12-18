import type { INotificationStrategy, NotificationChannel } from './notification.strategy';

/**
 * Map-backed Factory over injected channel strategies (OCP):
 * adding a new channel (PUSH, WhatsApp) means implementing a strategy and wiring it in the container.
 */
export class NotificationStrategyFactory {
  private readonly strategies = new Map<NotificationChannel, INotificationStrategy>();

  constructor(strategies: INotificationStrategy[]) {
    for (const strategy of strategies) {
      this.strategies.set(strategy.channel, strategy);
    }
  }

  getStrategy(channel: NotificationChannel): INotificationStrategy {
    const strategy = this.strategies.get(channel);
    if (!strategy) {
      throw new Error(`No notification strategy configured for channel ${channel}.`);
    }
    return strategy;
  }
}


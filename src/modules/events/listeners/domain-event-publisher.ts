import type { DomainEvent } from '../models/domain/events/domain-events';
import type { AppLogger } from '../../../shared/utils/logger';

export type DomainEventHandler = (event: DomainEvent) => Promise<void> | void;

export interface IDomainEventPublisher {
  publish(event: DomainEvent): void;
}

/**
 * In-memory Observer dispatcher. Handlers run AFTER responding (`setImmediate`),
 * and failures are logged without rolling back the use case's main transaction.
 */
export class InMemoryDomainEventPublisher implements IDomainEventPublisher {
  private readonly handlers: DomainEventHandler[] = [];

  constructor(private readonly logger: AppLogger) {}

  subscribe(handler: DomainEventHandler): void {
    this.handlers.push(handler);
  }

  publish(event: DomainEvent): void {
    for (const handler of this.handlers) {
      setImmediate(() => {
        Promise.resolve()
          .then(() => handler(event))
          .catch((err: unknown) =>
            this.logger.error({ err, eventType: event.type }, 'Failed processing domain event'),
          );
      });
    }
  }
}


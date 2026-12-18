import { formatBogotaDateTime } from '../../../shared/utils/date-filter';
import type { DomainEvent } from '../models/domain/events/domain-events';
import type { Notification } from '../services/notification/notification.strategy';
import type { NotificationStrategyFactory } from '../services/notification/notification-strategy.factory';

export interface EventNotificationListenerOptions {
  ignoredEventTypes?: readonly DomainEvent['type'][];
}

/**
 * Observer: translates domain events into notifications and dispatches
 * them using the strategy for the target channel.
 */
export class EventNotificationListener {
  private readonly ignoredEventTypes: ReadonlySet<DomainEvent['type']>;

  constructor(
    private readonly strategyFactory: NotificationStrategyFactory,
    options: EventNotificationListenerOptions = {},
  ) {
    this.ignoredEventTypes = new Set(options.ignoredEventTypes ?? []);
  }

  readonly handle = async (event: DomainEvent): Promise<void> => {
    if (this.ignoredEventTypes.has(event.type)) {
      return;
    }
    const notification = this.toNotification(event);
    await this.strategyFactory.getStrategy(notification.channel).send(notification);
  };

  private toNotification(event: DomainEvent): Notification {
    switch (event.type) {
      case 'REGISTRATION_CONFIRMED':
        return {
          channel: event.userEmail ? 'EMAIL' : 'LOG',
          recipient: event.userEmail ?? event.userId,
          subject: `Inscripción confirmada: ${event.eventTitle}`,
          body: `Tu inscripción a "${event.eventTitle}" quedó confirmada. Inicia el ${formatBogotaDateTime(event.startTime)}.`,
        };
      case 'EVENT_APPROVED':
        return {
          channel: 'LOG',
          recipient: event.organizerId,
          subject: `Evento aprobado: ${event.eventTitle}`,
          body: `Tu evento "${event.eventTitle}" fue aprobado y ya es visible en el Radar.`,
        };
      case 'EVENT_REJECTED':
        return {
          channel: 'LOG',
          recipient: event.organizerId,
          subject: `Evento rechazado: ${event.eventTitle}`,
          body: `Tu evento "${event.eventTitle}" fue rechazado. Motivo: ${event.reason}`,
        };
      case 'EVENT_CANCELLED':
        return {
          channel: 'LOG',
          recipient: event.organizerId,
          subject: `Evento cancelado: ${event.eventTitle}`,
          body: `El evento "${event.eventTitle}" fue cancelado.`,
        };
      case 'EVENT_EXTENDED':
        return {
          channel: 'LOG',
          recipient: event.organizerId,
          subject: `Horario ampliado: ${event.eventTitle}`,
          body: `El evento "${event.eventTitle}" amplió su hora de finalización a ${formatBogotaDateTime(event.newEndTime)}.`,
        };
      case 'EVENT_RESCHEDULED':
        return {
          channel: 'LOG',
          recipient: event.organizerId,
          subject: `Reprogramación de evento: ${event.eventTitle}`,
          body: `El evento "${event.eventTitle}" actualizó su programación a ${formatBogotaDateTime(event.startTime)} (hasta ${formatBogotaDateTime(event.endTime)}) en ${event.specificLocation}.`,
        };
      case 'EVENT_REPORT_THRESHOLD_REACHED':
        return {
          channel: 'LOG',
          recipient: 'APROBADOR_ALERT_QUEUE',
          subject: `[ALERTA PRIORITARIA D-24] Evento con reportes múltiples: ${event.eventTitle}`,
          body: `El evento "${event.eventTitle}" alcanzó ${event.reportCount} reportes distintos y permanece PUBLICADO para revisión prioritaria de APROBADOR.`,
        };
    }
  }
}


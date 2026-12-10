/**
 * Eventos internos de dominio (Observer). Son objetos inmutables que el servicio
 * publica tras completar un caso de uso; los listeners reaccionan sin acoplar al servicio.
 */
export type DomainEvent =
  | {
      readonly type: 'EVENT_APPROVED';
      readonly eventId: string;
      readonly eventTitle: string;
      readonly organizerId: string;
      readonly occurredAt: Date;
    }
  | {
      readonly type: 'EVENT_REJECTED';
      readonly eventId: string;
      readonly eventTitle: string;
      readonly organizerId: string;
      readonly reason: string;
      readonly occurredAt: Date;
    }
  | {
      readonly type: 'EVENT_CANCELLED';
      readonly eventId: string;
      readonly eventTitle: string;
      readonly organizerId: string;
      readonly occurredAt: Date;
    }
  | {
      readonly type: 'REGISTRATION_CONFIRMED';
      readonly eventId: string;
      readonly eventTitle: string;
      readonly userId: string;
      readonly userEmail: string | null;
      readonly startTime: Date;
      readonly occurredAt: Date;
    }
  | {
      readonly type: 'EVENT_EXTENDED';
      readonly eventId: string;
      readonly eventTitle: string;
      readonly organizerId: string;
      readonly newEndTime: Date;
      readonly occurredAt: Date;
    }
  | {
      readonly type: 'EVENT_RESCHEDULED';
      readonly eventId: string;
      readonly eventTitle: string;
      readonly organizerId: string;
      readonly startTime: Date;
      readonly endTime: Date;
      readonly buildingId: string;
      readonly specificLocation: string;
      readonly occurredAt: Date;
    }
  | {
      readonly type: 'EVENT_REPORT_THRESHOLD_REACHED';
      readonly eventId: string;
      readonly eventTitle: string;
      readonly reportCount: number;
      readonly occurredAt: Date;
    };

export type DomainEventType = DomainEvent['type'];


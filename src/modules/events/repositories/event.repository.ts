import type { EventStatus } from '../models/domain/enums';
import type { Event } from '../models/domain/event';
import type { EventReport, EventWithStats, RadarCriteria, Registration } from '../models/domain/types';

export interface EventUpdateOptions {
  /** Re-validates `maxCapacity >= confirmedCount` and recalculates `availableCapacity` under `FOR UPDATE`. */
  syncCapacity?: boolean;
}

export interface IEventLifecyclePort {
  isBuildingActive(buildingId: string): Promise<boolean>;
  findActiveApproverIds(): Promise<string[]>;
}

/**
 * Puertos de persistencia. Los servicios y validadores dependen de estas
 * abstracciones (DIP), nunca de Prisma directamente.
 */
export interface IEventRepository {
  findById(id: string): Promise<Event | null>;
  findRadar(criteria: RadarCriteria, now: Date): Promise<EventWithStats[]>;
  create(event: Event): Promise<Event>;
  update(id: string, event: Event, options?: EventUpdateOptions): Promise<Event>;
  updateStatus(event: Event): Promise<Event>;
  transitionStatus(event: Event, expectedStatus: EventStatus): Promise<boolean>;
  countPendingProposalsByOrganizer(organizerId: string): Promise<number>;
  findOverlappingEvents(
    buildingId: string,
    specificLocation: string,
    startTime: Date,
    endTime: Date,
    excludeEventId?: string,
  ): Promise<Event[]>;
  findByOrganizer(organizerId: string, status?: Event['status']): Promise<Event[]>;
}

export interface IRegistrationRepository {
  findByEventAndUser(eventId: string, userId: string): Promise<Registration | null>;
  countActiveByEvent?(eventId: string): Promise<number>;
  /**
   * Reserva atómica de cupo. Devuelve `null` si no quedan cupos disponibles.
   * Debe ejecutarse en una única transacción para evitar sobrecupo concurrente.
   */
  reserveSeat(eventId: string, userId: string, hasLimitedCapacity: boolean): Promise<Registration | null>;
}

export interface EventReportDetail extends EventReport {
  eventTitle?: string;
  reviewedBy?: string | null;
  reviewedAt?: Date | null;
  resolutionNotes?: string | null;
}

export interface IEventReportRepository {
  existsByEventAndReporter(eventId: string, reporterUserId: string): Promise<boolean>;
  create(report: EventReport): Promise<EventReport>;
  countReportsByEvent(eventId: string): Promise<number>;
  findReports(filter?: { status?: string; eventId?: string }): Promise<EventReportDetail[]>;
  findById(id: string): Promise<EventReportDetail | null>;
  resolve(id: string, status: 'RESUELTO' | 'DESESTIMADO', reviewedBy: string, resolutionNotes: string): Promise<void>;
}

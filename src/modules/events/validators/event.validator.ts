import type { Event } from '../models/domain/event';
import type { Actor, EventReport } from '../models/domain/types';

/**
 * Nivel 2 de validación: invariantes y reglas de negocio (solo lectura).
 * Lanza excepciones semánticas (400 / 403 / 409 / 422); nunca modifica datos.
 */
export interface IEventValidator {
  validateNewEvent(event: Event, now: Date): void;
  validateDuplicateDates(startTime: Date, endTime: Date, now: Date): void;
  validateCanRegister(event: Event, attendee: Actor, now: Date): Promise<void>;
  validateCanReport(event: Event, reporter: Actor, report?: EventReport): Promise<void>;
  validateCanCancel(event: Event, actor: Actor): void;
}


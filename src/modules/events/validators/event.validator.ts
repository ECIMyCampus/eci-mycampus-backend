import type { Event } from '../models/domain/event';
import type { Actor, EventReport } from '../models/domain/types';

/**
 * Layer 2 validation: read-only business invariants and domain rules.
 * Throws semantic HTTP exceptions (400 / 403 / 409 / 422); never mutates state.
 */
export interface IEventValidator {
  validateNewEvent(event: Event, now: Date): void;
  validateDuplicateDates(startTime: Date, endTime: Date, now: Date): void;
  validateCanReport(event: Event, reporter: Actor, report?: EventReport): Promise<void>;
  validateCanCancel(event: Event, actor: Actor): void;
}


import type { Event, EventProps } from '../models/domain/event';
import type { Actor, EventReport, EventWithStats, RadarCriteria, Registration } from '../models/domain/types';
import type {
  PosterUploadValidationResult,
  PosterValidationOptions,
  PosterValidationResult,
} from './image-upload.service';

export interface EventUpdateCommandOptions {
  submit?: boolean;
}

/**
 * Casos de uso del dominio de eventos. Recibe y devuelve objetos de dominio
 * (nunca DTOs ni entidades Prisma).
 */
export interface IEventsService {
  getRadar(criteria: RadarCriteria): Promise<EventWithStats[]>;
  getEventById(eventId: string, viewer: Actor | null): Promise<Event>;
  createEvent(draft: Event, organizer: Actor, asDraft?: boolean): Promise<Event>;
  updateEvent(
    eventId: string,
    updates: Partial<EventProps>,
    actor: Actor,
    options?: EventUpdateCommandOptions,
  ): Promise<Event>;
  extendEvent(eventId: string, newEndTime: Date, actor: Actor): Promise<Event>;
  cancelEvent(eventId: string, actor: Actor, reason: string): Promise<Event>;
  relocateEvent(eventId: string, newBuildingId: string, newSpecificLocation: string, actor: Actor): Promise<Event>;
  duplicateEvent(eventId: string, newStartTime: Date, newEndTime: Date, actor: Actor): Promise<Event>;
  getOrganizerEvents(organizerId: string, status?: Event['status']): Promise<Event[]>;
  validatePoster(buffer: Buffer, maxSizeBytes?: number, declaredMimeType?: string): Promise<PosterValidationResult>;
  validateAndUploadPoster(buffer: Buffer, options?: PosterValidationOptions): Promise<PosterUploadValidationResult>;
  approveEvent(eventId: string, approver: Actor): Promise<Event>;
  rejectEvent(eventId: string, reason: string, approver: Actor): Promise<Event>;
  registerAttendee(eventId: string, attendee: Actor): Promise<Registration>;
  cancelAttendee?(eventId: string, attendee: Actor): Promise<void>;
  reportEvent(report: EventReport, reporter: Actor): Promise<EventReport>;
}

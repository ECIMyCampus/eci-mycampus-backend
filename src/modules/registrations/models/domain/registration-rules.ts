import {
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  InvalidStateException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';

export const ALLOWED_ACCESS_TYPES = ['LIBRE', 'REGISTRO_PREVIO', 'EXCLUSIVO_FACULTAD'] as const;
export const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

export interface RegistrationEventSnapshot {
  id: string;
  title: string;
  status: string;
  accessType: string;
  requiresRegistration: boolean;
  facultyId: string | null;
  startTime: Date;
  endTime: Date;
  maxCapacity: number | null;
  availableCapacity: number | null;
  organizerId: string;
}

/**
 * Pure domain guard shared by transactional persistence and in-memory doubles so
 * both HTTP entry points (`POST /registrations/events/:id` and `POST /events/:id/register`)
 * enforce identical reservation rules (`MC-REG-RF-01`, `MC-RN-062..065`).
 */
export function assertEventAllowsRegistration(
  event: RegistrationEventSnapshot | null,
  eventId: string,
  userId: string,
  attendeeFacultyId: string | null,
  now: Date,
  attendeeAffiliation?: string | null,
): asserts event is RegistrationEventSnapshot {
  if (!event) {
    throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
  }

  if ((event.status === 'BORRADOR' || event.status === 'RECHAZADO') && event.organizerId !== userId) {
    throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
  }

  if (event.status !== 'PUBLICADO') {
    throw new InvalidStateException(
      'Solo es posible inscribirse en eventos oficialmente publicados en el campus.',
    );
  }

  if (event.startTime.getTime() <= now.getTime()) {
    throw new BusinessRuleException(
      'No es posible inscribirse en un evento que ya inició o finalizó.',
    );
  }

  if (!event.requiresRegistration) {
    throw new BusinessRuleException(
      'Este evento es de acceso libre y no requiere inscripción.',
    );
  }

  if (!ALLOWED_ACCESS_TYPES.includes(event.accessType as (typeof ALLOWED_ACCESS_TYPES)[number])) {
    throw new BusinessRuleException('Modalidad de acceso del evento no admitida.');
  }

  if (event.accessType === 'EXCLUSIVO_FACULTAD') {
    if (attendeeAffiliation !== undefined && attendeeAffiliation !== 'ESTUDIANTE') {
      throw new ForbiddenException(
        'Este evento es exclusivo para estudiantes de la facultad convocante.',
        'ACCESS_DENIED',
      );
    }
    if (!event.facultyId || attendeeFacultyId !== event.facultyId) {
      throw new ForbiddenException(
        'Este evento es exclusivo para estudiantes de la facultad convocante.',
        'ACCESS_DENIED',
      );
    }
  }
}

/**
 * Validates that an event is visible for cancellation checks (`MC-REG-RF-02`, `MC-RN-022`).
 */
export function assertEventExistsForCancellation(
  event: RegistrationEventSnapshot | null,
  eventId: string,
  userId: string,
): asserts event is RegistrationEventSnapshot {
  if (!event) {
    throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
  }
  if ((event.status === 'BORRADOR' || event.status === 'RECHAZADO') && event.organizerId !== userId) {
    throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
  }
}

/**
 * Validates cancellation state & 2-hour cutoff before `startTime` (`MC-RN-067`, `MC-RN-068`).
 */
export function assertCancellationAllowed(
  registrationStatus: string | null,
  eventStartTime: Date,
  now: Date,
): void {
  if (!registrationStatus) {
    throw new ResourceNotFoundException('No posees una inscripción confirmada activa para este evento.');
  }

  if (registrationStatus === 'CANCELADA' || registrationStatus === 'ASISTIO') {
    throw new ConflictException('Esta inscripción ya no se puede cancelar.');
  }

  if (eventStartTime.getTime() - now.getTime() < TWO_HOURS_MS) {
    throw new ConflictException(
      'La cancelación voluntaria de cupo solo está permitida hasta 2 horas antes del inicio del evento.',
    );
  }
}

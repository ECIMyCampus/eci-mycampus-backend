import {
  buildRegistrationCancelledDraft,
  buildRegistrationConfirmedDraft,
} from '../../../../shared/application/event-notification-payloads';
import type { ITransactionalOutboxWriter } from '../../../../shared/application/outbox';
import type { IUnitOfWork } from '../../../../shared/application/unit-of-work';
import {
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import type { INotificationsService } from '../../../notifications';
import type {
  AttendeesListResponseDTO,
  FavoriteItemDTO,
  RegistrationResponseDTO,
} from '../../models/dto/response/registration.response.dto';
import type { IRegistrationRepository, ReserveSeatOutcome } from '../../repositories/registration.repository';
import type { IRegistrationsService, ReservationActor } from '../registrations.service';

const FORMULA_TRIGGER_START_RE = /^[=+\-@]/;

function normalizeActor(actorOrUserId: ReservationActor | string, userEmail?: string): ReservationActor {
  if (typeof actorOrUserId === 'string') {
    return { id: actorOrUserId, email: userEmail ?? null, facultyId: null };
  }
  return actorOrUserId;
}

/** Neutralize spreadsheet formula triggers and escape RFC-4180 delimiters while keeping existing columns. */
function formatCsvCell(rawValue: string): string {
  const value = String(rawValue);
  const isFormulaRisk =
    value.startsWith('\t') ||
    value.startsWith('\r') ||
    FORMULA_TRIGGER_START_RE.test(value.trimStart());
  const safeValue = isFormulaRisk ? `'${value}` : value;

  if (isFormulaRisk || /[",\r\n]/.test(safeValue)) {
    return `"${safeValue.replace(/"/g, '""')}"`;
  }

  return safeValue;
}

function unwrapReserveSeatOutcome(
  result: RegistrationResponseDTO | ReserveSeatOutcome,
): { registration: RegistrationResponseDTO; cycleCount: number } {
  if ('registration' in result && 'cycleCount' in result) {
    return result;
  }
  return { registration: result, cycleCount: 1 };
}

export class RegistrationsServiceImpl implements IRegistrationsService {
  private readonly clock: () => Date;

  constructor(
    private readonly registrationRepository: IRegistrationRepository,
    private readonly notificationsService?: INotificationsService,
    clock: () => Date = () => new Date(),
    private readonly unitOfWork?: IUnitOfWork,
    private readonly outboxWriter?: ITransactionalOutboxWriter,
  ) {
    this.clock = clock;
  }

  async reserveSeat(
    eventId: string,
    actorOrUserId: ReservationActor | string,
    userEmail?: string,
  ): Promise<RegistrationResponseDTO> {
    const actor = normalizeActor(actorOrUserId, userEmail);
    const now = this.clock();

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      return this.unitOfWork.execute(async (tx) => {
        const outcome = unwrapReserveSeatOutcome(
          await this.registrationRepository.reserveSeat(
            {
              eventId,
              userId: actor.id,
              actorFacultyId: actor.facultyId ?? null,
              now,
            },
            tx,
          ),
        );

        await outboxWriter.enqueue(
          tx,
          buildRegistrationConfirmedDraft({
            registrationId: outcome.registration.id,
            eventId,
            eventTitle: outcome.registration.eventTitle ?? '',
            userId: actor.id,
            userEmail: actor.email ?? null,
            cycleCount: outcome.cycleCount,
            startTime: outcome.registration.startTime ? new Date(outcome.registration.startTime) : undefined,
            endTime: outcome.registration.endTime ? new Date(outcome.registration.endTime) : undefined,
            specificLocation: outcome.registration.specificLocation,
          }),
        );

        return outcome.registration;
      });
    }

    const { registration } = unwrapReserveSeatOutcome(
      await this.registrationRepository.reserveSeat({
        eventId,
        userId: actor.id,
        actorFacultyId: actor.facultyId ?? null,
        now,
      }),
    );

    if (this.notificationsService) {
      await this.notificationsService.enqueueNotification({
        userId: actor.id,
        email: actor.email ?? undefined,
        title: 'Inscripción Confirmada',
        message: `Tu cupo para "${registration.eventTitle}" ha sido reservado exitosamente.`,
        type: 'RESERVA_CONFIRMADA',
        linkUrl: `/events/${eventId}`,
      });
    }

    return registration;
  }

  async cancelRegistration(
    eventId: string,
    actorOrUserId: ReservationActor | string,
    userEmail?: string,
  ): Promise<void> {
    const actor = normalizeActor(actorOrUserId, userEmail);
    const now = this.clock();

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      await this.unitOfWork.execute(async (tx) => {
        const outcome = await this.registrationRepository.cancelRegistration(
          {
            eventId,
            userId: actor.id,
            now,
          },
          tx,
        );

        await outboxWriter.enqueue(
          tx,
          buildRegistrationCancelledDraft({
            registrationId: outcome.registrationId ?? `${eventId}:${actor.id}`,
            eventId,
            eventTitle: outcome.eventTitle,
            userId: actor.id,
            userEmail: actor.email ?? null,
            cycleCount: outcome.cycleCount ?? 1,
          }),
        );
      });
      return;
    }

    const { eventTitle } = await this.registrationRepository.cancelRegistration({
      eventId,
      userId: actor.id,
      now,
    });

    if (this.notificationsService) {
      await this.notificationsService.enqueueNotification({
        userId: actor.id,
        email: actor.email ?? undefined,
        title: 'Inscripción Cancelada',
        message: `Has cancelado voluntariamente tu inscripción en "${eventTitle}". Tu cupo ha sido liberado.`,
        type: 'INFO',
        linkUrl: `/events/${eventId}`,
      });
    }
  }

  async getUserItinerary(userId: string, status?: string): Promise<RegistrationResponseDTO[]> {
    return this.registrationRepository.findUserItinerary(userId, status);
  }

  async getAttendees(
    eventId: string,
    requesterUserId: string,
  ): Promise<AttendeesListResponseDTO> {
    const data = await this.registrationRepository.findAttendeesByEvent(eventId);
    if (!data) {
      throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
    }

    // MC-REG-RF-05 / D-07 / MC-RN-071: strictly only the event organizer may list or export attendees.
    if (data.event.organizerId !== requesterUserId) {
      throw new ForbiddenException(
        'Solo el organizador de la actividad puede consultar o exportar el listado de asistentes.',
      );
    }

    const activeAttendees = data.attendees.filter((attendee) => attendee.status !== 'CANCELADA');

    return {
      eventId: data.event.id,
      eventTitle: data.event.title,
      totalAttendees: activeAttendees.length,
      attendees: activeAttendees,
    };
  }

  async exportAttendeesCsv(
    eventId: string,
    requesterUserId: string,
    ipAddress = 'internal',
  ): Promise<{ filename: string; csv: string }> {
    const result = await this.getAttendees(eventId, requesterUserId);
    const activeAttendees = result.attendees.filter((attendee) => attendee.status !== 'CANCELADA');
    const auditIp = ipAddress.trim() || 'internal';

    const headers = ['Nombre Completo', 'Correo Institucional', 'Estado', 'Fecha de Registro'];
    const rows = activeAttendees.map((a) =>
      [a.fullName, a.email, a.status, a.registeredAt].map(formatCsvCell).join(','),
    );

    const csv = `\uFEFF${[headers.join(','), ...rows].join('\n')}`;
    const filename = `asistentes_${result.eventId.slice(0, 8)}.csv`;

    await this.registrationRepository.recordAttendeesExportAudit({
      eventId: result.eventId,
      actorId: requesterUserId,
      totalAttendees: activeAttendees.length,
      ipAddress: auditIp,
    });

    return { filename, csv };
  }

  async addFavorite(eventId: string, userId: string): Promise<void> {
    const event = await this.registrationRepository.findEventForRegistration(eventId);
    if (!event) {
      throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
    }
    await this.registrationRepository.addFavorite(eventId, userId);
  }

  async removeFavorite(eventId: string, userId: string): Promise<void> {
    await this.registrationRepository.removeFavorite(eventId, userId);
  }

  async getUserFavorites(userId: string): Promise<FavoriteItemDTO[]> {
    return this.registrationRepository.findUserFavorites(userId);
  }
}

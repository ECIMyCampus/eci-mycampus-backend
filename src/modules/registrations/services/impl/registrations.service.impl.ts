import {
  BadRequestException,
  BusinessRuleException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import type { INotificationsService } from '../../../notifications';
import type {
  AttendeesListResponseDTO,
  FavoriteItemDTO,
  RegistrationResponseDTO,
} from '../../models/dto/response/registration.response.dto';
import type { IRegistrationRepository } from '../../repositories/registration.repository';
import type { IRegistrationsService } from '../registrations.service';

const FORMULA_TRIGGER_START_RE = /^[=+\-@]/;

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

export class RegistrationsServiceImpl implements IRegistrationsService {
  constructor(
    private readonly registrationRepository: IRegistrationRepository,
    private readonly notificationsService?: INotificationsService,
  ) {}

  async reserveSeat(eventId: string, userId: string, userEmail?: string): Promise<RegistrationResponseDTO> {
    const event = await this.registrationRepository.findEventForRegistration(eventId);
    if (!event) {
      throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
    }

    // RN-005: Solo eventos en estado PUBLICADO
    if (event.status !== 'PUBLICADO') {
      throw new BusinessRuleException('Solo es posible inscribirse en eventos oficialmente publicados en el campus (RN-005).');
    }

    // RN-005: El evento debe ser futuro
    if (event.startTime.getTime() <= Date.now()) {
      throw new BusinessRuleException('No es posible inscribirse en un evento que ya inició o finalizó (RN-005).');
    }

    const hasLimitedCapacity = event.maxCapacity !== null;

    // Reserva atómica con bloqueo a nivel de fila y detección de sobrecupo (RNF-CAP-01, RN-023)
    const registration = await this.registrationRepository.reserveSeat(eventId, userId, hasLimitedCapacity);

    if (!registration) {
      throw new BusinessRuleException(
        'Lo sentimos, los cupos para este evento se encuentran totalmente agotados (RNF-CAP-01, RN-023).',
      );
    }

    // Despacho confiable de confirmación vía Transactional Outbox e In-App (RNF-DIS-01, RF-NOT-01)
    if (this.notificationsService) {
      await this.notificationsService.enqueueNotification({
        userId,
        email: userEmail,
        title: 'Inscripción Confirmada',
        message: `Tu cupo para "${event.title}" ha sido reservado exitosamente.`,
        type: 'RESERVA_CONFIRMADA',
        linkUrl: `/events/${eventId}`,
      });
    }

    return registration;
  }

  async cancelRegistration(eventId: string, userId: string, userEmail?: string): Promise<void> {
    const event = await this.registrationRepository.findEventForRegistration(eventId);
    if (!event) {
      throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
    }

    const existing = await this.registrationRepository.findUserRegistration(eventId, userId);
    if (!existing || existing.status !== 'CONFIRMADA') {
      throw new ResourceNotFoundException('No posees una inscripción confirmada activa para este evento.');
    }

    // RN-006: Cancelación voluntaria permitida únicamente hasta 2 horas antes del inicio
    const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
    const timeUntilStart = event.startTime.getTime() - Date.now();

    if (timeUntilStart < TWO_HOURS_MS) {
      throw new BadRequestException(
        'La cancelación voluntaria de cupo solo está permitida hasta 2 horas antes del inicio del evento (RN-006).',
      );
    }

    const hasLimitedCapacity = event.maxCapacity !== null;
    await this.registrationRepository.cancelRegistration(eventId, userId, hasLimitedCapacity);

    // Notificación de liberación de cupo
    if (this.notificationsService) {
      await this.notificationsService.enqueueNotification({
        userId,
        email: userEmail,
        title: 'Inscripción Cancelada',
        message: `Has cancelado voluntariamente tu inscripción en "${event.title}". Tu cupo ha sido liberado.`,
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

    return {
      eventId: data.event.id,
      eventTitle: data.event.title,
      totalAttendees: data.attendees.length,
      attendees: data.attendees,
    };
  }

  async exportAttendeesCsv(
    eventId: string,
    requesterUserId: string,
    ipAddress = 'internal',
  ): Promise<{ filename: string; csv: string }> {
    const result = await this.getAttendees(eventId, requesterUserId);
    const auditIp = ipAddress.trim() || 'internal';

    const headers = ['ID Asistente', 'Nombre Completo', 'Correo Institucional', 'Estado', 'Fecha de Registro'];
    const rows = result.attendees.map((a) =>
      [a.userId, a.fullName, a.email, a.status, a.registeredAt].map(formatCsvCell).join(','),
    );

    const csv = [headers.join(','), ...rows].join('\n');
    const filename = `asistentes_${result.eventId.slice(0, 8)}.csv`;

    await this.registrationRepository.recordAttendeesExportAudit({
      eventId: result.eventId,
      actorId: requesterUserId,
      totalAttendees: result.totalAttendees,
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

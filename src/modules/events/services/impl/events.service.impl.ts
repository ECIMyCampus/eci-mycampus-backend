import {
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import { hasCapability } from '../../../../shared/security/identity';
import type { IDomainEventPublisher } from '../../listeners/domain-event-publisher';
import type { Event, EventProps } from '../../models/domain/event';
import type { Actor, EventReport, EventWithStats, RadarCriteria, Registration } from '../../models/domain/types';
import type {
  IEventReportRepository,
  IEventRepository,
  IRegistrationRepository,
} from '../../repositories/event.repository';
import type { IEventValidator } from '../../validators/event.validator';
import type { IEventsService } from '../events.service';
import type { IEventConflictService } from '../event-conflict.service';
import { EventConflictServiceImpl } from './event-conflict.service.impl';
import type { IImageUploadService, PosterValidationResult } from '../image-upload.service';
import { ImageUploadServiceImpl } from './image-upload.service.impl';

export type Clock = () => Date;

/**
 * Orquestador de casos de uso: carga -> valida (Validator) -> muta (Domain/State)
 * -> persiste (Repository) -> publica evento de dominio (Observer).
 */
export class EventsServiceImpl implements IEventsService {
  private readonly conflictService: IEventConflictService;
  private readonly imageUploadService: IImageUploadService;
  private readonly clock: Clock;

  constructor(
    private readonly eventRepository: IEventRepository,
    private readonly registrationRepository: IRegistrationRepository,
    private readonly reportRepository: IEventReportRepository,
    private readonly validator: IEventValidator,
    private readonly publisher: IDomainEventPublisher,
    conflictServiceOrClock?: IEventConflictService | Clock,
    imageUploadService?: IImageUploadService,
    clock?: Clock,
  ) {
    if (typeof conflictServiceOrClock === 'function') {
      this.clock = conflictServiceOrClock;
      this.conflictService = new EventConflictServiceImpl(eventRepository);
      this.imageUploadService = new ImageUploadServiceImpl();
    } else {
      this.conflictService = conflictServiceOrClock ?? new EventConflictServiceImpl(eventRepository);
      this.imageUploadService = imageUploadService ?? new ImageUploadServiceImpl();
      this.clock = clock ?? (() => new Date());
    }
  }

  getRadar(criteria: RadarCriteria): Promise<EventWithStats[]> {
    return this.eventRepository.findRadar(criteria, this.clock());
  }

  async getEventById(eventId: string, viewer: Actor | null): Promise<Event> {
    const event = await this.findEventOrThrow(eventId);
    if (event.status === 'BORRADOR') {
      if (viewer === null || !event.isOrganizedBy(viewer.id)) {
        throw notFound(eventId);
      }
      return event;
    }

    if (event.status !== 'PUBLICADO') {
      const canSeeNonPublished =
        viewer !== null &&
        (event.isOrganizedBy(viewer.id) || hasCapability(viewer, 'APROBADOR', 'ADMINISTRADOR'));
      if (!canSeeNonPublished) {
        throw notFound(eventId);
      }
    }
    return event;
  }

  async createEvent(draft: Event, organizer: Actor, asDraft = false): Promise<Event> {
    this.validator.validateNewEvent(draft, this.clock());
    const canPublishDirectly = hasCapability(organizer, 'PUBLICADOR', 'APROBADOR');

    // RN-018: Límite anti-spam de máximo 3 propuestas simultáneas en revisión para estudiantes sin publicación directa
    if (!canPublishDirectly && organizer.affiliation === 'ESTUDIANTE' && !asDraft) {
      const pendingCount = await this.eventRepository.countPendingProposalsByOrganizer(organizer.id);
      if (pendingCount >= 3) {
        throw new BusinessRuleException(
          'Límite anti-spam alcanzado: no puedes tener más de 3 propuestas pendientes de revisión simultáneamente (RN-018).',
        );
      }
    }

    if (!asDraft) {
      // RN-021: Detección preventiva de colisiones de espacio físico
      await this.conflictService.assertNoConflict({
        buildingId: draft.buildingId,
        specificLocation: draft.specificLocation,
        startTime: draft.startTime,
        endTime: draft.endTime,
      });

      // D-01 / MC-EVT-RF-02: Publicación directa con PUBLICADOR || APROBADOR; otros pasan a moderación
      draft.submit(canPublishDirectly);
    }

    const created = await this.eventRepository.create(draft);

    if (created.status === 'PUBLICADO') {
      this.publisher.publish({
        type: 'EVENT_APPROVED',
        eventId: created.id ?? '',
        eventTitle: created.title,
        organizerId: created.organizerId,
        occurredAt: this.clock(),
      });
    }

    return created;
  }

  async updateEvent(eventId: string, updates: Partial<EventProps>, actor: Actor): Promise<Event> {
    const event = await this.findEventOrThrow(eventId);

    if (!event.isOrganizedBy(actor.id)) {
      throw new ForbiddenException('Solo el propietario del evento puede modificarlo.', 'ACCESS_DENIED');
    }

    // Si cambian horarios o recinto, validar colisiones de espacio físico (RN-021)
    const newStart = updates.startTime ?? event.startTime;
    const newEnd = updates.endTime ?? event.endTime;
    const newBuilding = updates.buildingId ?? event.buildingId;
    const newLocation = updates.specificLocation ?? event.specificLocation;

    if (updates.startTime || updates.endTime || updates.buildingId || updates.specificLocation) {
      await this.conflictService.assertNoConflict({
        buildingId: newBuilding,
        specificLocation: newLocation,
        startTime: newStart,
        endTime: newEnd,
        excludeEventId: eventId,
      });
    }

    event.updateDetails(updates);
    return this.eventRepository.update(eventId, event);
  }

  async extendEvent(eventId: string, newEndTime: Date, actor: Actor): Promise<Event> {
    const event = await this.findEventOrThrow(eventId);

    if (!event.isOrganizedBy(actor.id)) {
      throw new ForbiddenException('Solo el propietario del evento puede extender su horario.', 'ACCESS_DENIED');
    }

    // RN-008: Validar ausencia de conflictos en la franja extendida
    await this.conflictService.assertNoConflict({
      buildingId: event.buildingId,
      specificLocation: event.specificLocation,
      startTime: event.endTime,
      endTime: newEndTime,
      excludeEventId: eventId,
    });

    event.extendEndTime(newEndTime);
    return this.eventRepository.update(eventId, event);
  }

  async cancelEvent(eventId: string, actor: Actor, reason?: string): Promise<Event> {
    const event = await this.findEventOrThrow(eventId);
    this.validator.validateCanCancel(event, actor);

    // RN-004: Cancelación voluntaria irreversible con justificación
    event.cancel(reason);
    const saved = await this.eventRepository.updateStatus(event);

    this.publisher.publish({
      type: 'EVENT_CANCELLED',
      eventId,
      eventTitle: saved.title,
      organizerId: saved.organizerId,
      occurredAt: this.clock(),
    });
    return saved;
  }

  async relocateEvent(
    eventId: string,
    newBuildingId: string,
    newSpecificLocation: string,
    actor: Actor,
  ): Promise<Event> {
    const event = await this.findEventOrThrow(eventId);

    if (!event.isOrganizedBy(actor.id)) {
      throw new ForbiddenException('Solo el propietario del evento puede reubicarlo.', 'ACCESS_DENIED');
    }

    // RN-021: Validar colisión en el nuevo espacio
    await this.conflictService.assertNoConflict({
      buildingId: newBuildingId,
      specificLocation: newSpecificLocation,
      startTime: event.startTime,
      endTime: event.endTime,
      excludeEventId: eventId,
    });

    event.relocate(newBuildingId, newSpecificLocation);
    return this.eventRepository.update(eventId, event);
  }

  async duplicateEvent(eventId: string, newStartTime: Date, newEndTime: Date, actor: Actor): Promise<Event> {
    const source = await this.findEventOrThrow(eventId);
    const isOwner = source.isOrganizedBy(actor.id);

    if (source.status === 'BORRADOR' && !isOwner) {
      throw notFound(eventId);
    }
    if (source.status !== 'PUBLICADO' && !isOwner && !hasCapability(actor, 'APROBADOR', 'ADMINISTRADOR')) {
      throw notFound(eventId);
    }
    if (!isOwner) {
      throw new ForbiddenException('Solo el propietario del evento puede duplicarlo.', 'ACCESS_DENIED');
    }

    const cloned = source.cloneWithNewDates(
      newStartTime,
      newEndTime,
      actor.id,
      actor.fullName ?? actor.email ?? undefined,
    );
    this.validator.validateNewEvent(cloned, this.clock());

    // RN-021: Validar colisión para las nuevas fechas
    await this.conflictService.assertNoConflict({
      buildingId: cloned.buildingId,
      specificLocation: cloned.specificLocation,
      startTime: cloned.startTime,
      endTime: cloned.endTime,
    });

    return this.eventRepository.create(cloned);
  }

  async getOrganizerEvents(organizerId: string, status?: Event['status']): Promise<Event[]> {
    return this.eventRepository.findByOrganizer(organizerId, status);
  }

  validatePoster(buffer: Buffer, maxSizeBytes?: number): PosterValidationResult {
    this.imageUploadService.assertValidImage(buffer, maxSizeBytes);
    return this.imageUploadService.validateImageBytes(buffer);
  }

  async approveEvent(eventId: string, approver: Actor): Promise<Event> {
    const event = await this.findModerableEvent(eventId, approver);

    // Detección preventiva de colisiones antes de aprobar
    await this.conflictService.assertNoConflict({
      buildingId: event.buildingId,
      specificLocation: event.specificLocation,
      startTime: event.startTime,
      endTime: event.endTime,
      excludeEventId: eventId,
    });

    event.approve();
    const transitioned = await this.eventRepository.transitionStatus(event, 'PENDIENTE_APROBACION');
    if (!transitioned) {
      throw new ConflictException(`El evento '${eventId}' ya fue procesado concurrentemente.`);
    }
    this.publisher.publish({
      type: 'EVENT_APPROVED',
      eventId,
      eventTitle: event.title,
      organizerId: event.organizerId,
      occurredAt: this.clock(),
    });
    return event;
  }

  async rejectEvent(eventId: string, reason: string, approver: Actor): Promise<Event> {
    const event = await this.findModerableEvent(eventId, approver);
    event.reject(reason);
    const transitioned = await this.eventRepository.transitionStatus(event, 'PENDIENTE_APROBACION');
    if (!transitioned) {
      throw new ConflictException(`El evento '${eventId}' ya fue procesado concurrentemente.`);
    }
    this.publisher.publish({
      type: 'EVENT_REJECTED',
      eventId,
      eventTitle: event.title,
      organizerId: event.organizerId,
      reason,
      occurredAt: this.clock(),
    });
    return event;
  }

  private async findModerableEvent(eventId: string, approver: Actor): Promise<Event> {
    if (!hasCapability(approver, 'APROBADOR')) {
      throw new ForbiddenException(
        'Solo los usuarios con capacidad APROBADOR pueden aprobar o rechazar eventos.',
        'ACCESS_DENIED',
      );
    }
    const event = await this.findEventOrThrow(eventId);
    if (event.status === 'BORRADOR' && !event.isOrganizedBy(approver.id)) {
      throw notFound(eventId);
    }
    if (event.isOrganizedBy(approver.id)) {
      throw new ForbiddenException(
        'El propietario del evento no puede aprobar ni rechazar su propia propuesta.',
        'ACCESS_DENIED',
      );
    }
    return event;
  }

  async registerAttendee(eventId: string, attendee: Actor): Promise<Registration> {
    const event = await this.findEventOrThrow(eventId);
    if (event.status === 'BORRADOR' && !event.isOrganizedBy(attendee.id)) {
      throw notFound(eventId);
    }
    event.assertAcceptsRegistrations();
    await this.validator.validateCanRegister(event, attendee, this.clock());

    const registration = await this.registrationRepository.reserveSeat(
      eventId,
      attendee.id,
      event.hasLimitedCapacity(),
    );
    if (!registration) {
      throw new ConflictException('Lo sentimos, los cupos para este evento acaban de agotarse.');
    }

    this.publisher.publish({
      type: 'REGISTRATION_CONFIRMED',
      eventId,
      eventTitle: event.title,
      userId: attendee.id,
      userEmail: attendee.email,
      startTime: event.startTime,
      occurredAt: this.clock(),
    });
    return registration;
  }

  async reportEvent(report: EventReport, reporter: Actor): Promise<EventReport> {
    const event = await this.findEventOrThrow(report.eventId);
    if (event.status === 'BORRADOR' && !event.isOrganizedBy(reporter.id)) {
      throw notFound(report.eventId);
    }
    event.assertAcceptsReports();
    await this.validator.validateCanReport(event, reporter);
    const created = await this.reportRepository.create(report);

    // RN-010: Umbral de reactividad ciudadana: al acumular 3 denuncias independientes,
    // el sistema activa alerta y suspende preventivamente el evento para dictamen de moderación.
    const activeReportsCount = await this.reportRepository.countReportsByEvent(report.eventId);
    if (activeReportsCount >= 3) {
      event.transitionTo('REUBICACION_LOGISTICA_PENDIENTE');
      await this.eventRepository.update(event.id!, event);
      this.publisher.publish({
        type: 'EVENT_REPORT_THRESHOLD_REACHED',
        eventId: event.id!,
        eventTitle: event.title,
        reportCount: activeReportsCount,
        occurredAt: this.clock(),
      });
    }

    return created;
  }

  private async findEventOrThrow(eventId: string): Promise<Event> {
    const event = await this.eventRepository.findById(eventId);
    if (!event) throw notFound(eventId);
    return event;
  }
}

function notFound(eventId: string): ResourceNotFoundException {
  return new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
}

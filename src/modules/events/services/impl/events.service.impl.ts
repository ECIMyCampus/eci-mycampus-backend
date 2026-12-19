import {
  buildEventApprovedDraft,
  buildEventCancelledDrafts,
  buildEventExtendedDrafts,
  buildEventProposalSubmittedDrafts,
  buildEventRejectedDraft,
  buildEventRescheduledDrafts,
  buildReportThresholdAlertDrafts,
} from '../../../../shared/application/event-notification-payloads';
import type { ITransactionalOutboxWriter } from '../../../../shared/application/outbox';
import type { IUnitOfWork, TransactionContext } from '../../../../shared/application/unit-of-work';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  InvalidStateException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import { hasCapability } from '../../../../shared/security/identity';
import type { INotificationsService } from '../../../notifications';
import type { IRegistrationsService } from '../../../registrations';
import type { IDomainEventPublisher } from '../../listeners/domain-event-publisher';
import type { EventStatus } from '../../models/domain/enums';
import type { Event, EventProps } from '../../models/domain/event';
import type { Actor, EventReport, EventWithStats, RadarCriteria, Registration } from '../../models/domain/types';
import type {
  EventTransitionSnapshot,
  IEventLifecyclePort,
  IEventReportRepository,
  IEventRepository,
  IRegistrationRepository,
} from '../../repositories/event.repository';
import type { IEventValidator } from '../../validators/event.validator';
import type { EventUpdateCommandOptions, IEventsService } from '../events.service';
import type { IEventConflictService } from '../event-conflict.service';
import { EventConflictServiceImpl } from './event-conflict.service.impl';
import type {
  IImageUploadService,
  PosterUploadValidationResult,
  PosterValidationOptions,
  PosterValidationResult,
} from '../image-upload.service';
import { ImageUploadServiceImpl } from './image-upload.service.impl';

export type Clock = () => Date;

function isLifecyclePort(candidate: unknown): candidate is IEventLifecyclePort {
  if (!candidate || typeof candidate !== 'object') return false;
  const port = candidate as Partial<IEventLifecyclePort>;
  return typeof port.isBuildingActive === 'function' && typeof port.findActiveApproverIds === 'function';
}

/**
 * Use-case orchestrator: load -> validate (Validator) -> mutate (Domain/State)
 * -> persist (Repository) -> publish domain event (Observer).
 */
export class EventsServiceImpl implements IEventsService {
  private readonly conflictService: IEventConflictService;
  private readonly imageUploadService: IImageUploadService;
  private readonly clock: Clock;
  private readonly notificationsService?: INotificationsService;
  private readonly lifecyclePort?: IEventLifecyclePort;
  private readonly registrationsService?: IRegistrationsService;
  private readonly unitOfWork?: IUnitOfWork;
  private readonly outboxWriter?: ITransactionalOutboxWriter;

  constructor(
    private readonly eventRepository: IEventRepository,
    private readonly registrationRepository: IRegistrationRepository,
    private readonly reportRepository: IEventReportRepository,
    private readonly validator: IEventValidator,
    private readonly publisher: IDomainEventPublisher,
    conflictServiceOrClock?: IEventConflictService | Clock,
    imageUploadService?: IImageUploadService,
    clock?: Clock,
    notificationsService?: INotificationsService,
    lifecyclePort?: IEventLifecyclePort,
    registrationsService?: IRegistrationsService,
    unitOfWork?: IUnitOfWork,
    outboxWriter?: ITransactionalOutboxWriter,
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
    this.notificationsService = notificationsService;
    this.lifecyclePort = lifecyclePort ?? (isLifecyclePort(eventRepository) ? eventRepository : undefined);
    this.registrationsService = registrationsService;
    this.unitOfWork = unitOfWork;
    this.outboxWriter = outboxWriter;
  }

  private async resolveApproverRecipients(
    excludeUserId: string | undefined,
    tx: TransactionContext,
  ): Promise<Array<{ id: string; email: string | null }>> {
    if (this.lifecyclePort?.findActiveApproverRecipients) {
      return this.lifecyclePort.findActiveApproverRecipients(excludeUserId, tx);
    }
    if (!this.lifecyclePort) return [];
    const ids = await this.lifecyclePort.findActiveApproverIds(tx);
    return ids.filter((id) => id !== excludeUserId).map((id) => ({ id, email: null }));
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
      const isOrganizerOrModerator =
        viewer !== null &&
        (event.isOrganizedBy(viewer.id) || hasCapability(viewer, 'APROBADOR', 'ADMINISTRADOR'));
      if (!isOrganizerOrModerator) {
        const canEnrolledViewerRead =
          viewer !== null &&
          (event.status === 'CANCELADO' || event.status === 'ARCHIVADO') &&
          Boolean(await this.registrationRepository.findByEventAndUser(eventId, viewer.id));
        if (!canEnrolledViewerRead) {
          throw notFound(eventId);
        }
      }
    }
    return event;
  }

  async createEvent(draft: Event, organizer: Actor, asDraft = false): Promise<Event> {
    this.validator.validateNewEvent(draft, this.clock());
    const canPublishDirectly = hasCapability(organizer, 'PUBLICADOR', 'APROBADOR');

    // RN-018: Anti-spam limit of at most 3 simultaneous proposals under review for accounts without direct publish permission
    const enforcePendingQuota = !canPublishDirectly && organizer.affiliation === 'ESTUDIANTE' && !asDraft;
    if (enforcePendingQuota) {
      const pendingCount = await this.eventRepository.countPendingProposalsByOrganizer(organizer.id);
      if (pendingCount >= 3) {
        throw new BusinessRuleException(
          'Límite anti-spam alcanzado: no puedes tener más de 3 propuestas pendientes de revisión simultáneamente (RN-018).',
        );
      }
    }

    if (!asDraft) {
      // RN-021: Preventive physical venue collision detection
      await this.conflictService.assertNoConflict({
        buildingId: draft.buildingId,
        specificLocation: draft.specificLocation,
        startTime: draft.startTime,
        endTime: draft.endTime,
      });

      // D-01 / MC-EVT-RF-02: Direct publication with PUBLICADOR || APROBADOR; others route to moderation
      draft.submit(canPublishDirectly);
    }

    const createOptions =
      !asDraft || enforcePendingQuota
        ? {
            ...(!asDraft ? { enforceSpaceConflict: true } : {}),
            ...(enforcePendingQuota ? { pendingProposalQuota: { organizerId: organizer.id, maxPending: 3 } } : {}),
          }
        : undefined;

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      return this.unitOfWork.execute(async (tx) => {
        const created = await this.eventRepository.create(draft, createOptions, tx);

        if (!asDraft && created.status === 'PENDIENTE_APROBACION' && created.id) {
          const approvers = await this.resolveApproverRecipients(organizer.id, tx);
          if (approvers.length > 0) {
            await outboxWriter.enqueueBatch(
              tx,
              buildEventProposalSubmittedDrafts({
                eventId: created.id,
                eventTitle: created.title,
                stateVersion: created.stateVersion || 1,
                approvers,
              }),
            );
          }
        }

        return created;
      });
    }

    const created = await this.eventRepository.create(draft, createOptions);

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

  async updateEvent(
    eventId: string,
    updates: Partial<EventProps>,
    actor: Actor,
    options?: EventUpdateCommandOptions,
  ): Promise<Event> {
    const event = await this.findEventOrThrow(eventId);

    if (!event.isOrganizedBy(actor.id)) {
      throw new ForbiddenException('Solo el propietario del evento puede modificarlo.', 'ACCESS_DENIED');
    }

    if (event.status === 'CANCELADO' || event.status === 'ARCHIVADO') {
      throw new InvalidStateException(`No se puede EDITAR el evento desde el estado ${event.status}.`);
    }

    const submitRequested = options?.submit === true;
    if (submitRequested && event.status !== 'BORRADOR' && event.status !== 'RECHAZADO') {
      throw new InvalidStateException(
        `Operación 'submit' no permitida en el estado ${event.status} (solo BORRADOR o RECHAZADO).`,
      );
    }

    const now = this.clock();
    const previousBuildingId = event.buildingId;
    const previousSpecificLocation = event.specificLocation;
    const newStart = updates.startTime ?? event.startTime;
    const newEnd = updates.endTime ?? event.endTime;
    const newBuilding = updates.buildingId ?? event.buildingId;
    const newLocation = updates.specificLocation ?? event.specificLocation;

    const startChanged = updates.startTime !== undefined && updates.startTime.getTime() !== event.startTime.getTime();
    const endChanged = updates.endTime !== undefined && updates.endTime.getTime() !== event.endTime.getTime();
    const buildingChanged = updates.buildingId !== undefined && updates.buildingId !== event.buildingId;
    const locationChanged =
      updates.specificLocation !== undefined && updates.specificLocation.trim() !== event.specificLocation.trim();
    const modalityChanged = updates.modality !== undefined && updates.modality !== event.modality;
    const scheduleOrLocationChanged =
      startChanged || endChanged || buildingChanged || locationChanged || modalityChanged;

    if (updates.startTime !== undefined || updates.endTime !== undefined || submitRequested) {
      if (newEnd <= newStart) {
        throw new BusinessRuleException('La fecha de finalización debe ser posterior a la fecha de inicio.');
      }
      if (newEnd <= now) {
        throw new BusinessRuleException('No se puede programar un evento que ya finalizó.');
      }
      if ((startChanged || submitRequested) && newStart <= now) {
        throw new BusinessRuleException('La nueva fecha de inicio debe ser posterior al momento actual.');
      }
    }

    const canPublishDirectly = hasCapability(actor, 'PUBLICADOR', 'APROBADOR');

    // RN-018: Anti-spam limit of at most 3 simultaneous proposals under review for accounts without direct publish permission
    const enforcePendingQuota = submitRequested && !canPublishDirectly && actor.affiliation === 'ESTUDIANTE';
    if (enforcePendingQuota) {
      const pendingCount = await this.eventRepository.countPendingProposalsByOrganizer(actor.id);
      if (pendingCount >= 3) {
        throw new BusinessRuleException(
          'Límite anti-spam alcanzado: no puedes tener más de 3 propuestas pendientes de revisión simultáneamente (RN-018).',
        );
      }
    }

    if (scheduleOrLocationChanged || submitRequested) {
      await this.assertBuildingActive(newBuilding);
    }

    const resultingRequiresRegistration = updates.requiresRegistration ?? event.requiresRegistration;
    const resultingMaxCapacity = updates.maxCapacity !== undefined ? updates.maxCapacity : event.maxCapacity;
    if (resultingMaxCapacity !== null && !resultingRequiresRegistration) {
      throw new BusinessRuleException('Solo los eventos con inscripción previa pueden definir un cupo máximo.');
    }

    const syncCapacity = updates.maxCapacity !== undefined || updates.requiresRegistration === false;
    let confirmedCount = 0;
    if (syncCapacity) {
      confirmedCount = await this.countConfirmedSeats(event);
      if (updates.requiresRegistration === false && confirmedCount > 0) {
        throw new ConflictException(
          'No se puede desactivar la inscripción cuando ya existen inscritos confirmados.',
        );
      }
      if (updates.maxCapacity !== undefined && updates.maxCapacity !== null && updates.maxCapacity < confirmedCount) {
        throw new ConflictException(
          'El cupo máximo no puede ser menor que los inscritos confirmados actuales.',
        );
      }
    }

    if (scheduleOrLocationChanged || submitRequested) {
      await this.conflictService.assertNoConflict({
        buildingId: newBuilding,
        specificLocation: newLocation,
        startTime: newStart,
        endTime: newEnd,
        excludeEventId: eventId,
      });
    }

    const { maxCapacity: requestedMaxCapacity, availableCapacity: _ignoredAvailable, ...detailUpdates } = updates;
    event.updateDetails(detailUpdates);
    if (requestedMaxCapacity !== undefined) {
      event.adjustCapacity(requestedMaxCapacity, confirmedCount);
    }

    if (scheduleOrLocationChanged) {
      event.handleScheduleOrLocationChange(canPublishDirectly);
    }
    if (submitRequested) {
      event.submit(canPublishDirectly);
    }

    const shouldVerifySpace = scheduleOrLocationChanged || submitRequested;
    const spaceReadWithoutExplicitMove =
      updates.buildingId === undefined && updates.specificLocation === undefined;
    const updateOptions = {
      syncCapacity: requestedMaxCapacity !== undefined,
      rejectTerminalStates: true,
      ...(enforcePendingQuota ? { pendingProposalQuota: { organizerId: actor.id, maxPending: 3 } } : {}),
      atomicUpdate: {
        updates,
        canPublishDirectly,
        now,
        ...(submitRequested ? { submit: true } : {}),
      },
      ...(shouldVerifySpace
        ? {
            spaceLockTarget: {
              buildingId: event.buildingId,
              specificLocation: event.specificLocation,
            },
            ...(spaceReadWithoutExplicitMove
              ? {
                  expectedSpace: {
                    buildingId: previousBuildingId,
                    specificLocation: previousSpecificLocation,
                  },
                }
              : {}),
            spaceConflictCheck: {
              startTime: event.startTime,
              endTime: event.endTime,
              onlyWhenPublished: false,
            },
            requireActiveBuildingId: event.buildingId,
          }
        : {}),
    };

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      return this.unitOfWork.execute(async (tx) => {
        let updatedSnapshot:
          | {
              previousStatus: EventStatus;
              newStatus: EventStatus;
              scheduleOrLocationChanged: boolean;
              stateVersion: number;
              pendingRescheduleNotice: boolean;
              wasPendingRescheduleNotice: boolean;
            }
          | undefined;

        const saved = await this.eventRepository.update(
          eventId,
          event,
          {
            ...updateOptions,
            onUpdated: (snapshot) => {
              updatedSnapshot = snapshot;
            },
          },
          tx,
        );

        const changedScheduleOrSpace = updatedSnapshot?.scheduleOrLocationChanged ?? scheduleOrLocationChanged;
        if (submitRequested && saved.status === 'PENDIENTE_APROBACION' && saved.id) {
          const approvers = await this.resolveApproverRecipients(actor.id, tx);
          if (approvers.length > 0) {
            await outboxWriter.enqueueBatch(
              tx,
              buildEventProposalSubmittedDrafts({
                eventId: saved.id,
                eventTitle: saved.title,
                stateVersion: updatedSnapshot?.stateVersion ?? saved.stateVersion,
                approvers,
              }),
            );
          }
        }

        if (
          saved.status === 'PUBLICADO' &&
          (changedScheduleOrSpace || updatedSnapshot?.wasPendingRescheduleNotice === true)
        ) {
          const confirmed = (await this.lifecyclePort?.findConfirmedAttendeeRecipients?.(eventId, tx)) ?? [];
          const organizer = await this.lifecyclePort?.findOrganizerRecipient?.(saved.organizerId, tx);
          const recipients = [...confirmed, ...(organizer ? [organizer] : [])];
          if (recipients.length > 0) {
            await outboxWriter.enqueueBatch(
              tx,
              buildEventRescheduledDrafts({
                eventId,
                eventTitle: saved.title,
                startTime: saved.startTime,
                endTime: saved.endTime,
                buildingId: saved.buildingId,
                specificLocation: saved.specificLocation,
                modality: saved.modality,
                stateVersion: updatedSnapshot?.stateVersion ?? saved.stateVersion,
                recipients,
              }),
            );
          }
        }

        return saved;
      });
    }

    const saved = await this.eventRepository.update(eventId, event, updateOptions);

    if (submitRequested && saved.status === 'PUBLICADO') {
      this.publisher.publish({
        type: 'EVENT_APPROVED',
        eventId,
        eventTitle: saved.title,
        organizerId: saved.organizerId,
        occurredAt: now,
      });
    }
    if (scheduleOrLocationChanged && saved.status === 'PUBLICADO') {
      this.publisher.publish({
        type: 'EVENT_RESCHEDULED',
        eventId,
        eventTitle: saved.title,
        organizerId: saved.organizerId,
        startTime: saved.startTime,
        endTime: saved.endTime,
        buildingId: saved.buildingId,
        specificLocation: saved.specificLocation,
        occurredAt: now,
      });
    }

    return saved;
  }

  async extendEvent(eventId: string, newEndTime: Date, actor: Actor): Promise<Event> {
    const event = await this.findEventOrThrow(eventId);

    if (!event.isOrganizedBy(actor.id)) {
      throw new ForbiddenException('Solo el propietario del evento puede extender su horario.', 'ACCESS_DENIED');
    }

    if (event.status !== 'PUBLICADO') {
      throw new InvalidStateException(`El evento no puede ampliarse en estado ${event.status}.`);
    }

    const now = this.clock();
    if (event.hasEnded(now)) {
      throw new ConflictException('El evento ya finalizó y no admite ampliación horaria.');
    }

    await this.assertBuildingActive(event.buildingId);

    const previousEndTime = event.endTime;
    // MC-EVT-RF-04A / MC-RN-049: checks > currentEndTime and <= originalEndTime + 2h.
    event.extendEndTime(newEndTime);

    // MC-EVT-RF-04A: verify no physical room overlap across the extended interval.
    await this.conflictService.assertNoConflict({
      buildingId: event.buildingId,
      specificLocation: event.specificLocation,
      startTime: previousEndTime,
      endTime: newEndTime,
      excludeEventId: eventId,
    });

    const extendOptions = {
      syncCapacity: false,
      spaceLockTarget: {
        buildingId: event.buildingId,
        specificLocation: event.specificLocation,
      },
      expectedSpace: {
        buildingId: event.buildingId,
        specificLocation: event.specificLocation,
      },
      expectedStatus: 'PUBLICADO' as const,
      extendValidation: { newEndTime, now },
      requireActiveBuildingId: event.buildingId,
      spaceConflictCheck: {
        usePreviousEndAsStart: true,
        endTime: newEndTime,
        onlyWhenPublished: false,
      },
    };

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      return this.unitOfWork.execute(async (tx) => {
        const saved = await this.eventRepository.update(eventId, event, extendOptions, tx);
        const recipients = (await this.lifecyclePort?.findConfirmedAttendeeRecipients?.(eventId, tx)) ?? [];
        if (recipients.length > 0) {
          await outboxWriter.enqueueBatch(
            tx,
            buildEventExtendedDrafts({
              eventId,
              eventTitle: saved.title,
              newEndTime: saved.endTime,
              recipients,
            }),
          );
        }
        return saved;
      });
    }

    const saved = await this.eventRepository.update(eventId, event, extendOptions);
    this.publisher.publish({
      type: 'EVENT_EXTENDED',
      eventId,
      eventTitle: saved.title,
      organizerId: saved.organizerId,
      newEndTime: saved.endTime,
      occurredAt: now,
    });
    return saved;
  }

  async cancelEvent(eventId: string, actor: Actor, reason: string): Promise<Event> {
    if (!this.unitOfWork || !this.outboxWriter) {
      throw new Error(
        'IUnitOfWork and ITransactionalOutboxWriter are required to execute cancelEvent atomically.',
      );
    }

    const outboxWriter = this.outboxWriter;
    return this.unitOfWork.execute(async (tx) => {
      const event = await this.eventRepository.findById(eventId, tx);
      if (!event) {
        throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
      }

      this.validator.validateCanCancel(event, actor);
      const expectedStatus = event.status;

      // MC-RN-051 / MC-RN-052 / MC-RN-098 / D-11: Irreversible cancellation with mandatory 10..500 reason.
      event.cancel(reason);

      const transitioned = await this.eventRepository.transitionStatus(
        event,
        expectedStatus,
        {},
        tx,
      );
      if (!transitioned) {
        throw new ConflictException(
          'El evento fue modificado o cancelado concurrentemente por otra operación.',
        );
      }

      await outboxWriter.cancelPendingEventReminders(tx, eventId);
      const recipients = (await this.lifecyclePort?.findConfirmedAttendeeRecipients?.(eventId, tx)) ?? [];
      if (recipients.length > 0) {
        await outboxWriter.enqueueBatch(
          tx,
          buildEventCancelledDrafts({
            eventId,
            eventTitle: event.title,
            reason: event.cancellationReason ?? reason.trim(),
            startTime: event.startTime,
            recipients,
          }),
        );
      }

      return (await this.eventRepository.findById(eventId, tx)) ?? event;
    });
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

    if (event.modality === 'VIRTUAL') {
      throw new BusinessRuleException('Un evento de modalidad VIRTUAL no admite reubicación física.');
    }

    if (event.status !== 'BORRADOR' && event.status !== 'PENDIENTE_APROBACION' && event.status !== 'PUBLICADO') {
      throw new InvalidStateException(`No se puede REUBICAR el evento desde el estado ${event.status}.`);
    }

    await this.assertBuildingActive(newBuildingId);

    // RN-021: Validate collision in the new venue
    await this.conflictService.assertNoConflict({
      buildingId: newBuildingId,
      specificLocation: newSpecificLocation,
      startTime: event.startTime,
      endTime: event.endTime,
      excludeEventId: eventId,
    });

    event.relocate(newBuildingId, newSpecificLocation, hasCapability(actor, 'PUBLICADOR', 'APROBADOR'));
    const relocateOptions = {
      syncCapacity: false,
      spaceLockTarget: {
        buildingId: newBuildingId,
        specificLocation: newSpecificLocation,
      },
      allowedPreviousStatuses: ['BORRADOR', 'PENDIENTE_APROBACION', 'PUBLICADO'] as const,
      requireActiveBuildingId: newBuildingId,
      spaceConflictCheck: {
        startTime: event.startTime,
        endTime: event.endTime,
        onlyWhenPublished: false,
      },
    };

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      return this.unitOfWork.execute(async (tx) => {
        let updatedSnapshot:
          | {
              previousStatus: EventStatus;
              newStatus: EventStatus;
              scheduleOrLocationChanged: boolean;
              stateVersion: number;
              pendingRescheduleNotice: boolean;
            }
          | undefined;
        const saved = await this.eventRepository.update(
          eventId,
          event,
          {
            ...relocateOptions,
            onUpdated: (snapshot) => {
              updatedSnapshot = snapshot;
            },
          },
          tx,
        );
        if (saved.status === 'PUBLICADO') {
          const confirmed = (await this.lifecyclePort?.findConfirmedAttendeeRecipients?.(eventId, tx)) ?? [];
          const organizer = await this.lifecyclePort?.findOrganizerRecipient?.(saved.organizerId, tx);
          const recipients = [...confirmed, ...(organizer ? [organizer] : [])];
          if (recipients.length > 0) {
            await outboxWriter.enqueueBatch(
              tx,
              buildEventRescheduledDrafts({
                eventId,
                eventTitle: saved.title,
                startTime: saved.startTime,
                endTime: saved.endTime,
                buildingId: saved.buildingId,
                specificLocation: saved.specificLocation,
                modality: saved.modality,
                stateVersion: updatedSnapshot?.stateVersion ?? saved.stateVersion,
                recipients,
              }),
            );
          }
        }
        return saved;
      });
    }

    const saved = await this.eventRepository.update(eventId, event, relocateOptions);

    if (saved.status === 'PUBLICADO') {
      this.publisher.publish({
        type: 'EVENT_RESCHEDULED',
        eventId,
        eventTitle: saved.title,
        organizerId: saved.organizerId,
        startTime: saved.startTime,
        endTime: saved.endTime,
        buildingId: saved.buildingId,
        specificLocation: saved.specificLocation,
        occurredAt: this.clock(),
      });
    }

    return saved;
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

    this.validator.validateDuplicateDates(newStartTime, newEndTime, this.clock());
    await this.assertBuildingActive(source.buildingId);

    const cloned = source.cloneWithNewDates(
      newStartTime,
      newEndTime,
      actor.id,
      actor.fullName ?? actor.email ?? undefined,
    );
    this.validator.validateNewEvent(cloned, this.clock());

    // RN-021: Validate collision for the new schedule
    await this.conflictService.assertNoConflict({
      buildingId: cloned.buildingId,
      specificLocation: cloned.specificLocation,
      startTime: cloned.startTime,
      endTime: cloned.endTime,
    });

    return this.eventRepository.create(cloned, {
      enforceSpaceConflict: true,
      requireActiveBuildingId: cloned.buildingId,
    });
  }

  async getOrganizerEvents(organizerId: string, status?: Event['status']): Promise<Event[]> {
    return this.eventRepository.findByOrganizer(organizerId, status);
  }

  async validatePoster(
    buffer: Buffer,
    maxSizeBytes?: number,
    declaredMimeType?: string,
  ): Promise<PosterValidationResult> {
    return this.imageUploadService.validateAndSanitizePoster(buffer, { maxSizeBytes, declaredMimeType });
  }

  async validateAndUploadPoster(
    buffer: Buffer,
    options?: PosterValidationOptions,
  ): Promise<PosterUploadValidationResult> {
    return this.imageUploadService.uploadPoster(buffer, options);
  }

  async approveEvent(eventId: string, approver: Actor): Promise<Event> {
    const event = await this.findModerableEvent(eventId, approver);

    if (event.status !== 'PENDIENTE_APROBACION') {
      // Preserve InvalidStateException (422) for already published, rejected, cancelled, or archived events.
      event.approve();
    }

    const now = this.clock();
    if (event.startTime.getTime() <= now.getTime()) {
      throw new BadRequestException(
        'No es posible aprobar un evento cuya fecha de inicio ya ocurrió o está en curso.',
      );
    }

    // Preventive collision check before approval
    await this.conflictService.assertNoConflict({
      buildingId: event.buildingId,
      specificLocation: event.specificLocation,
      startTime: event.startTime,
      endTime: event.endTime,
      excludeEventId: eventId,
    });

    event.approve();

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      await this.unitOfWork.execute(async (tx) => {
        let transitionSnapshot: EventTransitionSnapshot | undefined;
        const transitioned = await this.eventRepository.transitionStatus(
          event,
          'PENDIENTE_APROBACION',
          {
            enforceSpaceConflict: true,
            requireStartAfter: now,
            rejectSelfOrganizerId: approver.id,
            onTransitioned: (snapshot) => {
              transitionSnapshot = snapshot;
            },
          },
          tx,
        );
        if (!transitioned) {
          throw new ConflictException(`El evento '${eventId}' ya fue procesado concurrentemente.`);
        }

        const drafts = [
          buildEventApprovedDraft({
            eventId,
            eventTitle: transitionSnapshot?.title ?? event.title,
            organizer: {
              id: transitionSnapshot?.organizerId ?? event.organizerId,
              email: transitionSnapshot?.organizerEmail ?? null,
            },
            stateVersion: transitionSnapshot?.stateVersion ?? event.stateVersion + 1,
          }),
        ];

        // Emit EVENT_RESCHEDULED exclusively when the approved event carried a pending D-03 schedule/location change.
        if (transitionSnapshot?.wasPendingRescheduleNotice) {
          const attendees = (await this.lifecyclePort?.findConfirmedAttendeeRecipients?.(eventId, tx)) ?? [];
          if (attendees.length > 0) {
            drafts.push(
              ...buildEventRescheduledDrafts({
                eventId,
                eventTitle: transitionSnapshot.title,
                startTime: transitionSnapshot.startTime,
                endTime: transitionSnapshot.endTime,
                buildingId: transitionSnapshot.buildingId,
                specificLocation: transitionSnapshot.specificLocation,
                modality: transitionSnapshot.modality,
                stateVersion: transitionSnapshot.stateVersion,
                recipients: attendees,
              }),
            );
          }
        }

        await outboxWriter.enqueueBatch(tx, drafts);
      });
      return event;
    }

    const transitioned = await this.eventRepository.transitionStatus(event, 'PENDIENTE_APROBACION', {
      enforceSpaceConflict: true,
      requireStartAfter: now,
      rejectSelfOrganizerId: approver.id,
    });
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

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      await this.unitOfWork.execute(async (tx) => {
        let transitionSnapshot: EventTransitionSnapshot | undefined;
        const transitioned = await this.eventRepository.transitionStatus(
          event,
          'PENDIENTE_APROBACION',
          {
            rejectSelfOrganizerId: approver.id,
            onTransitioned: (snapshot) => {
              transitionSnapshot = snapshot;
            },
          },
          tx,
        );
        if (!transitioned) {
          throw new ConflictException(`El evento '${eventId}' ya fue procesado concurrentemente.`);
        }

        await outboxWriter.enqueue(
          tx,
          buildEventRejectedDraft({
            eventId,
            eventTitle: transitionSnapshot?.title ?? event.title,
            organizer: {
              id: transitionSnapshot?.organizerId ?? event.organizerId,
              email: transitionSnapshot?.organizerEmail ?? null,
            },
            reason,
            stateVersion: transitionSnapshot?.stateVersion ?? event.stateVersion + 1,
          }),
        );
      });
      return event;
    }

    const transitioned = await this.eventRepository.transitionStatus(event, 'PENDIENTE_APROBACION', {
      rejectSelfOrganizerId: approver.id,
    });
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
    if (!this.registrationsService) {
      throw new Error('IRegistrationsService is required to process event registrations.');
    }

    const reserved = await this.registrationsService.reserveSeat(eventId, {
      id: attendee.id,
      email: attendee.email,
      facultyId: attendee.facultyId,
    });

    if (!(this.unitOfWork && this.outboxWriter)) {
      this.publisher.publish({
        type: 'REGISTRATION_CONFIRMED',
        eventId: reserved.eventId,
        eventTitle: reserved.eventTitle ?? '',
        userId: reserved.userId,
        userEmail: attendee.email,
        startTime: new Date(reserved.startTime ?? this.clock()),
        occurredAt: this.clock(),
      });
    }

    return {
      id: reserved.id,
      eventId: reserved.eventId,
      userId: reserved.userId,
      status: reserved.status,
      registeredAt: new Date(reserved.registeredAt),
      cancelledAt: reserved.cancelledAt ? new Date(reserved.cancelledAt) : null,
    };
  }

  async cancelAttendee(eventId: string, attendee: Actor): Promise<void> {
    if (!this.registrationsService) {
      throw new Error('IRegistrationsService is required to cancel event registrations.');
    }

    await this.registrationsService.cancelRegistration(eventId, {
      id: attendee.id,
      email: attendee.email,
      facultyId: attendee.facultyId,
    });
  }

  async reportEvent(report: EventReport, reporter: Actor): Promise<EventReport> {
    const event = await this.findEventOrThrow(report.eventId);
    if (event.status === 'BORRADOR' && !event.isOrganizedBy(reporter.id)) {
      throw notFound(report.eventId);
    }
    event.assertAcceptsReports();
    await this.validator.validateCanReport(event, reporter, report);

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      return this.unitOfWork.execute(async (tx) => {
        const { report: created, activeReportsCount, thresholdCrossed } =
          await this.reportRepository.createWithThresholdCheck(report, tx);

        // MC-EVT-RF-08 / D-24 / MC-RN-059: only notify APROBADOR users once upon crossing 3 active reports inside the same ACID transaction.
        if (thresholdCrossed) {
          const approvers = await this.resolveApproverRecipients(undefined, tx);
          if (approvers.length > 0 && created.id) {
            await outboxWriter.enqueueBatch(
              tx,
              buildReportThresholdAlertDrafts({
                eventId: event.id!,
                eventTitle: event.title,
                reportCount: activeReportsCount,
                triggeringReportId: created.id,
                approvers,
              }),
            );
          }
        }

        return created;
      });
    }

    const { report: created, activeReportsCount, thresholdCrossed } =
      await this.reportRepository.createWithThresholdCheck(report);

    // MC-EVT-RF-08 / D-24 / MC-RN-059: only notify APROBADOR users once upon crossing 3 active reports while keeping PUBLICADO.
    if (thresholdCrossed) {
      const approverIds = this.lifecyclePort ? await this.lifecyclePort.findActiveApproverIds() : [];
      if (this.notificationsService && approverIds.length > 0) {
        for (const approverId of approverIds) {
          await this.notificationsService.enqueueNotification({
            userId: approverId,
            title: `[ALERTA PRIORITARIA] Evento reportado (${activeReportsCount}): ${event.title}`,
            message: `El evento "${event.title}" acumuló ${activeReportsCount} reportes distintos y permanece PUBLICADO pendiente de revisión prioritaria.`,
            type: 'ALERTA_PRIORITARIA',
            linkUrl: `/events/${event.id}`,
          });
        }
      }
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

  private async assertBuildingActive(buildingId: string): Promise<void> {
    if (!this.lifecyclePort) return;
    const isActive = await this.lifecyclePort.isBuildingActive(buildingId);
    if (!isActive) {
      throw new BusinessRuleException('El edificio seleccionado no está disponible o se encuentra inactivo.');
    }
  }

  private async countConfirmedSeats(event: Event): Promise<number> {
    const repoConfirmed =
      event.id && this.registrationRepository.countActiveByEvent
        ? await this.registrationRepository.countActiveByEvent(event.id)
        : 0;
    const impliedOccupied =
      event.maxCapacity !== null && event.availableCapacity !== null
        ? Math.max(0, event.maxCapacity - event.availableCapacity)
        : 0;
    return Math.max(repoConfirmed, impliedOccupied);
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

import { mapLegacyRoleToAuthz } from '../../../src/shared/security/identity';
import { Event, MAX_EVENT_EXTENSION_MS, type EventProps } from '../../../src/modules/events/models/domain/event';
import type { EventStatus } from '../../../src/modules/events/models/domain/enums';
import type { Actor, EventReport, EventWithStats, RadarCriteria, Registration } from '../../../src/modules/events/models/domain/types';
import type {
  EventCreateOptions,
  EventReportDetail,
  EventTransitionOptions,
  EventUpdateOptions,
  IEventLifecyclePort,
  IEventReportRepository,
  IEventRepository,
  IRegistrationRepository,
  ReportCreationOutcome,
} from '../../../src/modules/events/repositories/event.repository';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  InvalidStateException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';
import type { IDomainEventPublisher } from '../../../src/modules/events/listeners/domain-event-publisher';
import type { DomainEvent } from '../../../src/modules/events/models/domain/events/domain-events';
import type { INotificationsService } from '../../../src/modules/notifications';
import {
  RegistrationsServiceImpl,
  type CancelRegistrationOutcome,
  type CancelRegistrationRepoParams,
  type EventRegistrationDetails,
  type IRegistrationRepository as IUnifiedRegistrationRepository,
  type IRegistrationsService,
  type RegistrationResponseDTO,
  type ReserveSeatRepoParams,
} from '../../../src/modules/registrations';
import { assertEventAllowsRegistration } from '../../../src/modules/registrations/models/domain/registration-rules';

export const NOW = new Date('2026-11-10T15:00:00.000Z');
export const EVENT_ID = '11111111-1111-4111-8111-111111111111';

export function buildEvent(overrides: Partial<EventProps> = {}): Event {
  const start = overrides.startTime ?? new Date(Date.now() + 86400000 * 2);
  const end = overrides.endTime ?? new Date(start.getTime() + 14400000);

  return new Event({
    id: EVENT_ID,
    title: 'Hackathon ECI 2026',
    description: 'Maratón de programación de 24 horas',
    category: 'ACADEMICO',
    facultyId: null,
    organizerId: 'organizer-1',
    organizerName: 'Semillero de IA',
    buildingId: 'BLQ-A',
    specificLocation: 'Auditorio A-101',
    startTime: start,
    endTime: end,
    originalEndTime: overrides.originalEndTime ?? end,
    status: 'PUBLICADO',
    accessType: 'LIBRE',
    price: '0.00',
    isPublic: true,
    requiresRegistration: true,
    maxCapacity: 50,
    imageUrl: null,
    tags: ['ia', 'hackathon'],
    modality: 'PRESENCIAL',
    ...overrides,
  });
}

export function buildActor(overrides: Partial<Actor> = {}): Actor {
  const role = overrides.role ?? (overrides.affiliation === 'PERSONAL' ? 'DOCENTE' : 'ESTUDIANTE');
  const email =
    overrides.email ??
    (overrides.affiliation === 'PERSONAL' ? 'docente@escuelaing.edu.co' : 'ana.perez@mail.escuelaing.edu.co');
  const mapped = mapLegacyRoleToAuthz(role, email ?? undefined, overrides.isAuthorizedOrganizer ?? false);
  const permissions = overrides.permissions ?? mapped.capabilities;
  const isAuthorizedOrganizer =
    overrides.isAuthorizedOrganizer ??
    (permissions.includes('PUBLICADOR') || permissions.includes('APROBADOR'));

  return {
    id: 'student-1',
    email,
    fullName: 'Ana Pérez',
    affiliation: overrides.affiliation ?? mapped.affiliation,
    permissions,
    tokenVersion: 0,
    role,
    facultyId: null,
    isAuthorizedOrganizer,
    ...overrides,
  };
}

function cloneEvent(event: Event): Event {
  return new Event({
    id: event.id,
    title: event.title,
    description: event.description,
    category: event.category,
    facultyId: event.facultyId,
    organizerId: event.organizerId,
    organizerName: event.organizerName,
    buildingId: event.buildingId,
    specificLocation: event.specificLocation,
    startTime: new Date(event.startTime),
    endTime: new Date(event.endTime),
    originalEndTime: new Date(event.originalEndTime),
    status: event.status,
    accessType: event.accessType,
    price: event.price,
    isPublic: event.isPublic,
    requiresRegistration: event.requiresRegistration,
    maxCapacity: event.maxCapacity,
    availableCapacity: event.availableCapacity,
    imageUrl: event.imageUrl,
    tags: event.tags,
    modality: event.modality,
    paymentInstructions: event.paymentInstructions,
    isFeatured: event.isFeatured,
    rejectionReason: event.rejectionReason,
    cancellationReason: event.cancellationReason,
    createdAt: event.createdAt ? new Date(event.createdAt) : undefined,
    updatedAt: event.updatedAt ? new Date(event.updatedAt) : undefined,
  });
}

export class InMemoryEventRepository implements IEventRepository, IEventLifecyclePort {
  readonly events = new Map<string, Event>();
  readonly buildings = new Map<string, boolean>([
    ['BLQ-A', true],
    ['BLQ-B', true],
    ['BLQ-C', true],
    ['BIB-LLR', true],
  ]);
  readonly approverIds: string[] = [];
  private sequence = 0;
  registrationRepository?: InMemoryRegistrationRepository;

  async findById(id: string) {
    const found = this.events.get(id);
    return found ? cloneEvent(found) : null;
  }

  async findRadar(criteria: RadarCriteria, now: Date): Promise<EventWithStats[]> {
    return [...this.events.values()]
      .filter(
        (event) =>
          event.status === 'PUBLICADO' &&
          event.endTime >= now &&
          (event.isPublic || (criteria.viewerFacultyId != null && event.facultyId === criteria.viewerFacultyId)) &&
          (!criteria.category || event.category === criteria.category) &&
          (!criteria.facultyId || event.facultyId === criteria.facultyId),
      )
      .slice(0, criteria.limit)
      .map((event) => ({ event: cloneEvent(event), registrationsCount: 0, favoritesCount: 0 }));
  }

  private findFirstOverlapSync(
    buildingId: string,
    specificLocation: string,
    startTime: Date,
    endTime: Date,
    excludeEventId?: string,
  ): Event | undefined {
    const normalizedLocation = specificLocation.trim().toLowerCase();
    for (const e of this.events.values()) {
      if (e.id === excludeEventId) continue;
      if (e.status !== 'PUBLICADO') continue;
      if (e.buildingId !== buildingId) continue;
      if (e.specificLocation.trim().toLowerCase() !== normalizedLocation) continue;
      if (e.startTime < endTime && e.endTime > startTime) {
        return e;
      }
    }
    return undefined;
  }

  async create(event: Event, options?: EventCreateOptions) {
    if (options?.pendingProposalQuota) {
      const count = [...this.events.values()].filter(
        (e) => e.organizerId === options.pendingProposalQuota!.organizerId && e.status === 'PENDIENTE_APROBACION',
      ).length;
      if (count >= options.pendingProposalQuota.maxPending) {
        throw new BusinessRuleException(
          'Límite anti-spam alcanzado: no puedes tener más de 3 propuestas pendientes de revisión simultáneamente (RN-018).',
        );
      }
    }
    if (options?.requireActiveBuildingId && this.buildings.get(options.requireActiveBuildingId) !== true) {
      throw new BusinessRuleException('El edificio seleccionado no está disponible o se encuentra inactivo.');
    }
    if (options?.enforceSpaceConflict) {
      const overlap = this.findFirstOverlapSync(
        event.buildingId,
        event.specificLocation,
        event.startTime,
        event.endTime,
      );
      if (overlap) {
        throw new BusinessRuleException(
          `Conflicto de espacio físico (RN-021): El evento '${overlap.title}' ya está programado en '${event.specificLocation}' entre ${overlap.startTime.toISOString()} y ${overlap.endTime.toISOString()}.`,
        );
      }
    }

    const id = event.id ?? `generated-${++this.sequence}`;
    const saved = new Event({
      title: event.title,
      description: event.description,
      category: event.category,
      facultyId: event.facultyId,
      organizerId: event.organizerId,
      organizerName: event.organizerName,
      buildingId: event.buildingId,
      specificLocation: event.specificLocation,
      startTime: event.startTime,
      endTime: event.endTime,
      originalEndTime: event.originalEndTime,
      status: event.status,
      accessType: event.accessType,
      price: event.price,
      isPublic: event.isPublic,
      requiresRegistration: event.requiresRegistration,
      maxCapacity: event.maxCapacity,
      availableCapacity: event.availableCapacity,
      imageUrl: event.imageUrl,
      tags: event.tags,
      modality: event.modality,
      paymentInstructions: event.paymentInstructions,
      isFeatured: event.isFeatured,
      rejectionReason: event.rejectionReason,
      cancellationReason: event.cancellationReason,
      id,
    });
    this.events.set(id, cloneEvent(saved));
    return saved;
  }

  async update(id: string, event: Event, options?: EventUpdateOptions) {
    if (options?.pendingProposalQuota) {
      const count = [...this.events.values()].filter(
        (e) =>
          e.id !== id &&
          e.organizerId === options.pendingProposalQuota!.organizerId &&
          e.status === 'PENDIENTE_APROBACION',
      ).length;
      if (count >= options.pendingProposalQuota.maxPending) {
        throw new BusinessRuleException(
          'Límite anti-spam alcanzado: no puedes tener más de 3 propuestas pendientes de revisión simultáneamente (RN-018).',
        );
      }
    }
    const existing = this.events.get(id);
    if (!existing) {
      throw new ResourceNotFoundException(`Evento con ID '${id}' no encontrado.`);
    }
    if (options?.expectedStatus && existing.status !== options.expectedStatus) {
      throw new InvalidStateException(`El evento no puede ampliarse en estado ${existing.status}.`);
    }
    if (options?.allowedPreviousStatuses && !options.allowedPreviousStatuses.includes(existing.status)) {
      throw new InvalidStateException(`No se puede modificar el evento desde el estado ${existing.status}.`);
    }
    if (options?.rejectTerminalStates && (existing.status === 'CANCELADO' || existing.status === 'ARCHIVADO')) {
      throw new InvalidStateException(`No se puede EDITAR el evento desde el estado ${existing.status}.`);
    }
    if (
      options?.expectedSpace &&
      (existing.buildingId !== options.expectedSpace.buildingId ||
        existing.specificLocation.trim().toLowerCase() !==
          options.expectedSpace.specificLocation.trim().toLowerCase())
    ) {
      throw new ConflictException(
        'El evento fue modificado o reubicado concurrentemente; recarga antes de continuar.',
      );
    }
    if (options?.extendValidation) {
      if (existing.endTime <= options.extendValidation.now) {
        throw new ConflictException('El evento ya finalizó y no admite ampliación horaria.');
      }
      if (options.extendValidation.newEndTime <= existing.endTime) {
        throw new BusinessRuleException(
          'La nueva hora de finalización debe ser estrictamente posterior al fin actual del evento.',
        );
      }
      if (
        options.extendValidation.newEndTime.getTime() - existing.originalEndTime.getTime() >
        MAX_EVENT_EXTENSION_MS
      ) {
        throw new BusinessRuleException('La ampliación acumulada de horario no puede superar 2 horas (MC-RN-049).');
      }
    }
    if (options?.requireActiveBuildingId && this.buildings.get(options.requireActiveBuildingId) !== true) {
      throw new BusinessRuleException('El edificio seleccionado no está disponible o se encuentra inactivo.');
    }
    if (
      options?.spaceConflictCheck &&
      (options.spaceConflictCheck.onlyWhenPublished !== true || event.status === 'PUBLICADO')
    ) {
      const conflictStart = options.spaceConflictCheck.usePreviousEndAsStart
        ? existing.endTime
        : (options.spaceConflictCheck.startTime ?? event.startTime);
      const overlap = this.findFirstOverlapSync(
        event.buildingId,
        event.specificLocation,
        conflictStart,
        options.spaceConflictCheck.endTime,
        id,
      );
      if (overlap) {
        throw new BusinessRuleException(
          `Conflicto de espacio físico (RN-021): El evento '${overlap.title}' ya está programado en '${event.specificLocation}' entre ${overlap.startTime.toISOString()} y ${overlap.endTime.toISOString()}.`,
        );
      }
    }
    if (options?.syncCapacity && existing && this.registrationRepository) {
      const confirmed = await this.registrationRepository.countActiveByEvent(id);
      if (event.maxCapacity !== null && event.maxCapacity < confirmed) {
        throw new ConflictException(
          'El cupo máximo no puede ser menor que los inscritos confirmados actuales.',
        );
      }
    }
    const scheduleOrLocationChanged =
      existing.startTime.getTime() !== event.startTime.getTime() ||
      existing.endTime.getTime() !== event.endTime.getTime() ||
      existing.buildingId !== event.buildingId ||
      existing.specificLocation.trim() !== event.specificLocation.trim() ||
      existing.modality !== event.modality;
    this.events.set(id, cloneEvent(event));
    options?.onUpdated?.({
      previousStatus: existing.status,
      newStatus: event.status,
      scheduleOrLocationChanged,
      stateVersion: event.stateVersion,
      pendingRescheduleNotice: existing.pendingRescheduleNotice ?? false,
      wasPendingRescheduleNotice: existing.pendingRescheduleNotice ?? false,
    });
    return cloneEvent(event);
  }

  async isBuildingActive(buildingId: string): Promise<boolean> {
    return this.buildings.get(buildingId) === true;
  }

  async findActiveApproverIds(): Promise<string[]> {
    return [...new Set(this.approverIds)];
  }

  async updateStatus(event: Event) {
    this.events.set(event.id!, cloneEvent(event));
    return cloneEvent(event);
  }

  async transitionStatus(
    event: Event,
    expectedStatus: EventStatus,
    options?: EventTransitionOptions,
  ): Promise<boolean> {
    if (!event.id) return false;
    const isApprovalTransition = expectedStatus === 'PENDIENTE_APROBACION' && event.status === 'PUBLICADO';
    const selfOrganizerId = options?.rejectSelfOrganizerId?.trim();
    if (isApprovalTransition && !selfOrganizerId) {
      throw new ForbiddenException(
        'Se requiere la identidad obligatoria del aprobador para aprobar la propuesta.',
        'ACCESS_DENIED',
      );
    }
    const current = this.events.get(event.id);
    if (!current) {
      return false;
    }
    if (current.status === 'BORRADOR' && selfOrganizerId && current.organizerId !== selfOrganizerId) {
      return false;
    }
    if (selfOrganizerId && current.organizerId === selfOrganizerId) {
      throw new ForbiddenException(
        'El propietario del evento no puede aprobar ni rechazar su propia propuesta.',
        'ACCESS_DENIED',
      );
    }
    if (current.status !== expectedStatus) {
      return false;
    }
    if (options?.requireStartAfter && current.startTime.getTime() <= options.requireStartAfter.getTime()) {
      throw new BadRequestException(
        'No es posible aprobar un evento cuya fecha de inicio ya ocurrió o está en curso.',
      );
    }
    if (options?.enforceSpaceConflict) {
      if (
        current.buildingId !== event.buildingId ||
        current.specificLocation.trim().toLowerCase() !== event.specificLocation.trim().toLowerCase() ||
        current.startTime.getTime() !== event.startTime.getTime() ||
        current.endTime.getTime() !== event.endTime.getTime()
      ) {
        return false;
      }
      if (event.status === 'PUBLICADO') {
        const overlap = this.findFirstOverlapSync(
          current.buildingId,
          current.specificLocation,
          current.startTime,
          current.endTime,
          event.id,
        );
        if (overlap) {
          throw new BusinessRuleException(
            `Conflicto de espacio físico (RN-021): El evento '${overlap.title}' ya está programado en '${current.specificLocation}' entre ${overlap.startTime.toISOString()} y ${overlap.endTime.toISOString()}.`,
          );
        }
      }
    }
    this.events.set(event.id, cloneEvent(event));
    return true;
  }

  async countPendingProposalsByOrganizer(organizerId: string): Promise<number> {
    return [...this.events.values()].filter(
      (e) => e.organizerId === organizerId && e.status === 'PENDIENTE_APROBACION',
    ).length;
  }

  async findOverlappingEvents(
    buildingId: string,
    specificLocation: string,
    startTime: Date,
    endTime: Date,
    excludeEventId?: string,
  ): Promise<Event[]> {
    return [...this.events.values()].filter((e) => {
      if (e.id === excludeEventId) return false;
      if (e.status !== 'PUBLICADO') return false;
      if (e.buildingId !== buildingId) return false;
      if (e.specificLocation.toLowerCase() !== specificLocation.toLowerCase()) return false;
      return e.startTime < endTime && e.endTime > startTime;
    });
  }

  async findByOrganizer(organizerId: string, status?: Event['status']): Promise<Event[]> {
    return [...this.events.values()].filter((e) => {
      if (e.organizerId !== organizerId) return false;
      if (status && e.status !== status) return false;
      return true;
    });
  }
}

export class InMemoryRegistrationRepository implements IRegistrationRepository {
  readonly registrations: Registration[] = [];
  seatsLeft = Number.POSITIVE_INFINITY;

  async findByEventAndUser(eventId: string, userId: string) {
    return this.registrations.find((r) => r.eventId === eventId && r.userId === userId) ?? null;
  }

  async countActiveByEvent(eventId: string): Promise<number> {
    return this.registrations.filter(
      (r) => r.eventId === eventId && (r.status === 'CONFIRMADA' || r.status === 'ASISTIO'),
    ).length;
  }

  seedConfirmed(eventId: string, userId: string): Registration {
    const registration: Registration = {
      id: `reg-${this.registrations.length + 1}`,
      eventId,
      userId,
      status: 'CONFIRMADA',
      registeredAt: NOW,
      cancelledAt: null,
    };
    this.registrations.push(registration);
    return registration;
  }
}

export function createUnifiedRegistrationsServiceForEventsTests(
  eventsRepo: InMemoryEventRepository,
  registrationsRepo: InMemoryRegistrationRepository,
  notificationsService?: INotificationsService,
  clock: () => Date = () => NOW,
): IRegistrationsService {
  const bridgeRepo: IUnifiedRegistrationRepository = {
    async findEventForRegistration(eventId: string): Promise<EventRegistrationDetails | null> {
      const event = eventsRepo.events.get(eventId);
      if (!event) return null;
      return {
        id: event.id!,
        title: event.title,
        status: event.status,
        accessType: event.accessType,
        requiresRegistration: event.requiresRegistration,
        facultyId: event.facultyId,
        startTime: event.startTime,
        endTime: event.endTime,
        maxCapacity: event.maxCapacity,
        availableCapacity: event.availableCapacity,
        organizerId: event.organizerId,
      };
    },
    async findUserRegistration(): Promise<RegistrationResponseDTO | null> {
      return null;
    },
    async reserveSeat(params: ReserveSeatRepoParams): Promise<RegistrationResponseDTO> {
      const event = eventsRepo.events.get(params.eventId) ?? null;
      const snapshot = event
        ? {
            id: event.id!,
            title: event.title,
            status: event.status,
            accessType: event.accessType,
            requiresRegistration: event.requiresRegistration,
            facultyId: event.facultyId,
            startTime: event.startTime,
            endTime: event.endTime,
            maxCapacity: event.maxCapacity,
            availableCapacity: event.availableCapacity,
            organizerId: event.organizerId,
          }
        : null;

      assertEventAllowsRegistration(snapshot, params.eventId, params.userId, params.actorFacultyId ?? null, params.now);

      const existing = registrationsRepo.registrations.find(
        (r) => r.eventId === params.eventId && r.userId === params.userId,
      );
      if (existing && (existing.status === 'CONFIRMADA' || existing.status === 'ASISTIO')) {
        throw new ConflictException('Ya tienes una inscripción activa para este evento.');
      }

      if (event!.maxCapacity !== null) {
        const remaining =
          registrationsRepo.seatsLeft !== Number.POSITIVE_INFINITY
            ? Math.min(event!.availableCapacity ?? 0, registrationsRepo.seatsLeft)
            : (event!.availableCapacity ?? 0);
        if (remaining <= 0) {
          throw new ConflictException('Lo sentimos, los cupos para este evento se encuentran totalmente agotados.');
        }
        event!.updateDetails({ availableCapacity: remaining - 1 });
        if (registrationsRepo.seatsLeft !== Number.POSITIVE_INFINITY) {
          registrationsRepo.seatsLeft = remaining - 1;
        }
      }

      let saved: Registration;
      if (existing && existing.status === 'CANCELADA') {
        existing.status = 'CONFIRMADA';
        existing.registeredAt = params.now;
        existing.cancelledAt = null;
        saved = existing;
      } else {
        saved = {
          id: `reg-${registrationsRepo.registrations.length + 1}`,
          eventId: params.eventId,
          userId: params.userId,
          status: 'CONFIRMADA',
          registeredAt: params.now,
          cancelledAt: null,
        };
        registrationsRepo.registrations.push(saved);
      }

      return {
        id: saved.id!,
        eventId: saved.eventId,
        userId: saved.userId,
        status: saved.status,
        registeredAt: saved.registeredAt.toISOString(),
        cancelledAt: saved.cancelledAt?.toISOString() ?? null,
        eventTitle: event!.title,
        startTime: event!.startTime.toISOString(),
        endTime: event!.endTime.toISOString(),
        buildingId: event!.buildingId,
        specificLocation: event!.specificLocation,
      };
    },
    async cancelRegistration(_params: CancelRegistrationRepoParams): Promise<CancelRegistrationOutcome> {
      throw new Error('Not used in events service bridge');
    },
    async findUserItinerary() {
      return [];
    },
    async findAttendeesByEvent() {
      return null;
    },
    async recordAttendeesExportAudit() {},
    async addFavorite() {},
    async removeFavorite() {},
    async findUserFavorites() {
      return [];
    },
  };

  return new RegistrationsServiceImpl(bridgeRepo, notificationsService, clock);
}

export class InMemoryReportRepository implements IEventReportRepository {
  readonly reports: (EventReport & {
    id: string;
    createdAt: Date;
    reviewedBy?: string | null;
    reviewedAt?: Date | null;
    resolutionNotes?: string | null;
    eventTitle?: string;
  })[] = [];

  async existsByEventAndReporter(eventId: string, reporterUserId: string) {
    return this.reports.some((r) => r.eventId === eventId && r.reporterUserId === reporterUserId);
  }

  async create(report: EventReport) {
    if (await this.existsByEventAndReporter(report.eventId, report.reporterUserId)) {
      throw new ConflictException('Ya registraste una denuncia para este evento.');
    }
    const saved = { ...report, id: `report-${this.reports.length + 1}`, createdAt: NOW };
    this.reports.push(saved);
    return saved;
  }

  async createWithThresholdCheck(report: EventReport): Promise<ReportCreationOutcome> {
    if (this.reports.some((r) => r.eventId === report.eventId && r.reporterUserId === report.reporterUserId)) {
      throw new ConflictException('Ya registraste una denuncia para este evento.');
    }
    const previousActiveCount = this.reports.filter(
      (r) => r.eventId === report.eventId && (r.status === 'RECIBIDO' || r.status === 'EN_REVISION'),
    ).length;
    const saved = { ...report, id: `report-${this.reports.length + 1}`, createdAt: NOW };
    this.reports.push(saved);
    const activeReportsCount =
      previousActiveCount + (saved.status === 'RECIBIDO' || saved.status === 'EN_REVISION' ? 1 : 0);
    return {
      report: saved,
      activeReportsCount,
      thresholdCrossed: previousActiveCount < 3 && activeReportsCount >= 3,
    };
  }

  async countReportsByEvent(eventId: string): Promise<number> {
    return this.reports.filter(
      (r) => r.eventId === eventId && (r.status === 'RECIBIDO' || r.status === 'EN_REVISION'),
    ).length;
  }

  async findReports(filter?: { status?: string; eventId?: string }): Promise<EventReportDetail[]> {
    return this.reports.filter((r) => {
      if (filter?.status && r.status !== filter.status) return false;
      if (filter?.eventId && r.eventId !== filter.eventId) return false;
      return true;
    });
  }

  async findById(id: string): Promise<EventReportDetail | null> {
    return this.reports.find((r) => r.id === id) ?? null;
  }

  async resolve(id: string, status: 'RESUELTO' | 'DESESTIMADO', reviewedBy: string, resolutionNotes: string): Promise<void> {
    const report = this.reports.find((r) => r.id === id);
    if (report) {
      report.status = status;
      report.reviewedBy = reviewedBy;
      report.reviewedAt = new Date();
      report.resolutionNotes = resolutionNotes;
    }
  }
}

export class RecordingPublisher implements IDomainEventPublisher {
  readonly published: DomainEvent[] = [];
  publish(event: DomainEvent) {
    this.published.push(event);
  }
}

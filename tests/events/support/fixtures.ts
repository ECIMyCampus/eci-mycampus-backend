import { mapLegacyRoleToAuthz } from '../../../src/shared/security/identity';
import { Event, type EventProps } from '../../../src/modules/events/models/domain/event';
import type { Actor, EventReport, EventWithStats, RadarCriteria, Registration } from '../../../src/modules/events/models/domain/types';
import type {
  EventReportDetail,
  EventUpdateOptions,
  IEventLifecyclePort,
  IEventReportRepository,
  IEventRepository,
  IRegistrationRepository,
} from '../../../src/modules/events/repositories/event.repository';
import { ConflictException } from '../../../src/shared/errors/app.exception';
import type { IDomainEventPublisher } from '../../../src/modules/events/listeners/domain-event-publisher';
import type { DomainEvent } from '../../../src/modules/events/models/domain/events/domain-events';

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

  async create(event: Event) {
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
    const existing = this.events.get(id);
    if (options?.syncCapacity && existing && this.registrationRepository) {
      const confirmed = await this.registrationRepository.countActiveByEvent(id);
      if (event.maxCapacity !== null && event.maxCapacity < confirmed) {
        throw new ConflictException(
          'El cupo máximo no puede ser menor que los inscritos confirmados actuales.',
        );
      }
    }
    this.events.set(id, cloneEvent(event));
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

  async transitionStatus(event: Event, expectedStatus: Event['status']): Promise<boolean> {
    if (!event.id) return false;
    const current = this.events.get(event.id);
    if (!current || current.status !== expectedStatus) {
      return false;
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

  async reserveSeat(eventId: string, userId: string, hasLimitedCapacity: boolean) {
    if (hasLimitedCapacity) {
      if (this.seatsLeft <= 0) return null;
      this.seatsLeft -= 1;
    }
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
    const saved = { ...report, id: `report-${this.reports.length + 1}`, createdAt: NOW };
    this.reports.push(saved);
    return saved;
  }

  async countReportsByEvent(eventId: string): Promise<number> {
    return this.reports.filter((r) => r.eventId === eventId).length;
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

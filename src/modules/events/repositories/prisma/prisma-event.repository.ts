import type { PrismaClient } from '@prisma/client';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  InvalidStateException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import { EventEntityMapper } from '../../mappers/event-entity.mapper';
import type { EventStatus } from '../../models/domain/enums';
import { MAX_EVENT_EXTENSION_MS, type Event } from '../../models/domain/event';
import type { EventWithStats, RadarCriteria } from '../../models/domain/types';
import type {
  EventCreateOptions,
  EventTransitionOptions,
  EventUpdateOptions,
  IEventLifecyclePort,
  IEventRepository,
} from '../event.repository';
import { EventSpecs } from '../spec/event.specs';
import {
  findPublishedSpaceConflictTx,
  isBuildingActiveTx,
  lockEventRowTx,
  lockEventSpaceTx,
  normalizeEventSpaceLocation,
} from './event-space-conflict';

export class PrismaEventRepository implements IEventRepository, IEventLifecyclePort {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly entityMapper: EventEntityMapper,
  ) {}

  async findById(id: string): Promise<Event | null> {
    const entity = await this.prisma.event.findUnique({ where: { id } });
    return entity ? this.entityMapper.toDomain(entity) : null;
  }

  async findRadar(criteria: RadarCriteria, now: Date): Promise<EventWithStats[]> {
    const rows = await this.prisma.event.findMany({
      where: EventSpecs.radar(criteria, now),
      include: {
        _count: {
          select: {
            registrations: { where: { status: 'CONFIRMADA' } },
            favorites: true,
          },
        },
      },
      orderBy: [{ startTime: 'asc' }, { title: 'asc' }],
      take: criteria.limit,
    });

    return rows.map(({ _count, ...entity }) => ({
      event: this.entityMapper.toDomain(entity),
      registrationsCount: _count.registrations,
      favoritesCount: _count.favorites,
    }));
  }

  async create(event: Event, options?: EventCreateOptions): Promise<Event> {
    if (!options?.enforceSpaceConflict && !options?.requireActiveBuildingId) {
      const entity = await this.prisma.event.create({ data: this.entityMapper.toCreateData(event) });
      return this.entityMapper.toDomain(entity);
    }

    return this.prisma.$transaction(async (tx) => {
      if (options.enforceSpaceConflict) {
        await lockEventSpaceTx(tx, event.buildingId, event.specificLocation);
      }

      if (options.requireActiveBuildingId) {
        const active = await isBuildingActiveTx(tx, options.requireActiveBuildingId);
        if (!active) {
          throw new BusinessRuleException('El edificio seleccionado no está disponible o se encuentra inactivo.');
        }
      }

      if (options.enforceSpaceConflict) {
        const conflict = await findPublishedSpaceConflictTx(tx, {
          buildingId: event.buildingId,
          specificLocation: event.specificLocation,
          startTime: event.startTime,
          endTime: event.endTime,
        });
        if (conflict) {
          throw new BusinessRuleException(
            `Conflicto de espacio físico (RN-021): El evento '${conflict.title}' ya está programado en '${event.specificLocation}' entre ${conflict.startTime.toISOString()} y ${conflict.endTime.toISOString()}.`,
          );
        }
      }

      const entity = await tx.event.create({ data: this.entityMapper.toCreateData(event) });
      return this.entityMapper.toDomain(entity);
    });
  }

  async update(id: string, event: Event, options?: EventUpdateOptions): Promise<Event> {
    return this.prisma.$transaction(async (tx) => {
      // Lock order: destination space advisory lock first, then target event row lock (deadlock-free).
      if (options?.spaceLockTarget) {
        await lockEventSpaceTx(tx, options.spaceLockTarget.buildingId, options.spaceLockTarget.specificLocation);
      }

      await lockEventRowTx(tx, id);
      const existing = await tx.event.findUnique({
        where: { id },
        select: {
          buildingId: true,
          specificLocation: true,
          startTime: true,
          endTime: true,
          originalEndTime: true,
          status: true,
          maxCapacity: true,
          availableCapacity: true,
        },
      });
      if (!existing) {
        throw new ResourceNotFoundException(`Evento con ID '${id}' no encontrado.`);
      }

      if (options?.expectedStatus && existing.status !== options.expectedStatus) {
        throw new InvalidStateException(`El evento no puede ampliarse en estado ${existing.status}.`);
      }

      if (
        options?.allowedPreviousStatuses &&
        !options.allowedPreviousStatuses.includes(existing.status as EventStatus)
      ) {
        throw new InvalidStateException(`No se puede modificar el evento desde el estado ${existing.status}.`);
      }

      if (
        options?.rejectTerminalStates &&
        (existing.status === 'CANCELADO' || existing.status === 'ARCHIVADO')
      ) {
        throw new InvalidStateException(`No se puede EDITAR el evento desde el estado ${existing.status}.`);
      }

      if (
        options?.expectedSpace &&
        (existing.buildingId !== options.expectedSpace.buildingId ||
          normalizeEventSpaceLocation(existing.specificLocation) !==
            normalizeEventSpaceLocation(options.expectedSpace.specificLocation))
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
        if (options.extendValidation.newEndTime.getTime() - existing.originalEndTime.getTime() > MAX_EVENT_EXTENSION_MS) {
          throw new BusinessRuleException(
            'La ampliación acumulada de horario no puede superar 2 horas (MC-RN-049).',
          );
        }
      }

      if (options?.requireActiveBuildingId) {
        const active = await isBuildingActiveTx(tx, options.requireActiveBuildingId);
        if (!active) {
          throw new BusinessRuleException('El edificio seleccionado no está disponible o se encuentra inactivo.');
        }
      }

      if (
        options?.spaceConflictCheck &&
        (options.spaceConflictCheck.onlyWhenPublished !== true || event.status === 'PUBLICADO')
      ) {
        const conflictStart = options.spaceConflictCheck.usePreviousEndAsStart
          ? existing.endTime
          : (options.spaceConflictCheck.startTime ?? event.startTime);
        const conflict = await findPublishedSpaceConflictTx(tx, {
          buildingId: event.buildingId,
          specificLocation: event.specificLocation,
          startTime: conflictStart,
          endTime: options.spaceConflictCheck.endTime,
          excludeEventId: id,
        });
        if (conflict) {
          throw new BusinessRuleException(
            `Conflicto de espacio físico (RN-021): El evento '${conflict.title}' ya está programado en '${event.specificLocation}' entre ${conflict.startTime.toISOString()} y ${conflict.endTime.toISOString()}.`,
          );
        }
      }

      const syncCapacity = options?.syncCapacity === true;
      if (syncCapacity) {
        const activeRegistrations = await tx.eventRegistration.count({
          where: { eventId: id, status: { in: ['CONFIRMADA', 'ASISTIO'] } },
        });
        const impliedOccupied =
          existing.maxCapacity !== null && existing.availableCapacity !== null
            ? Math.max(0, existing.maxCapacity - existing.availableCapacity)
            : 0;
        const confirmedCount = Math.max(activeRegistrations, impliedOccupied);

        if (event.maxCapacity !== null && event.maxCapacity < confirmedCount) {
          throw new ConflictException(
            'El cupo máximo no puede ser menor que los inscritos confirmados actuales.',
          );
        }

        event.adjustCapacity(event.maxCapacity, confirmedCount);
      }

      const entity = await tx.event.update({
        where: { id },
        data: this.entityMapper.toUpdateData(event, syncCapacity),
      });
      return this.entityMapper.toDomain(entity);
    });
  }

  async isBuildingActive(buildingId: string): Promise<boolean> {
    return isBuildingActiveTx(this.prisma, buildingId);
  }

  async findActiveApproverIds(): Promise<string[]> {
    const rows = await this.prisma.userCapability.findMany({
      where: {
        capability: 'APROBADOR',
        user: { isActive: true },
      },
      select: { userId: true },
    });
    return [...new Set(rows.map((r) => r.userId))];
  }

  async updateStatus(event: Event): Promise<Event> {
    const entity = await this.prisma.event.update({
      where: { id: event.id },
      data: this.entityMapper.toStatusUpdateData(event),
    });
    return this.entityMapper.toDomain(entity);
  }

  async transitionStatus(
    event: Event,
    expectedStatus: EventStatus,
    options?: EventTransitionOptions,
  ): Promise<boolean> {
    if (!event.id) return false;
    const eventId = event.id;
    const isApprovalTransition = expectedStatus === 'PENDIENTE_APROBACION' && event.status === 'PUBLICADO';
    const selfOrganizerId = options?.rejectSelfOrganizerId?.trim();

    if (isApprovalTransition && !selfOrganizerId) {
      throw new ForbiddenException(
        'Se requiere la identidad obligatoria del aprobador para aprobar la propuesta.',
        'ACCESS_DENIED',
      );
    }

    if (!options?.enforceSpaceConflict && !options?.requireStartAfter && !selfOrganizerId) {
      const updated = await this.prisma.event.updateMany({
        where: { id: eventId, status: expectedStatus },
        data: {
          status: event.status,
          rejectionReason: event.rejectionReason,
          cancellationReason: event.cancellationReason,
        },
      });
      return updated.count === 1;
    }

    return this.prisma.$transaction(async (tx) => {
      if (options?.enforceSpaceConflict) {
        await lockEventSpaceTx(tx, event.buildingId, event.specificLocation);
      }

      await lockEventRowTx(tx, eventId);
      const existing = await tx.event.findUnique({
        where: { id: eventId },
        select: {
          status: true,
          organizerId: true,
          buildingId: true,
          specificLocation: true,
          startTime: true,
          endTime: true,
        },
      });

      if (!existing) {
        return false;
      }

      if (existing.status === 'BORRADOR' && selfOrganizerId && existing.organizerId !== selfOrganizerId) {
        return false;
      }

      if (selfOrganizerId && existing.organizerId === selfOrganizerId) {
        throw new ForbiddenException(
          'El propietario del evento no puede aprobar ni rechazar su propia propuesta.',
          'ACCESS_DENIED',
        );
      }

      if (existing.status !== expectedStatus) {
        return false;
      }

      if (options?.requireStartAfter && existing.startTime.getTime() <= options.requireStartAfter.getTime()) {
        throw new BadRequestException(
          'No es posible aprobar un evento cuya fecha de inicio ya ocurrió o está en curso.',
        );
      }

      if (
        options?.enforceSpaceConflict &&
        (existing.buildingId !== event.buildingId ||
          normalizeEventSpaceLocation(existing.specificLocation) !==
            normalizeEventSpaceLocation(event.specificLocation) ||
          existing.startTime.getTime() !== event.startTime.getTime() ||
          existing.endTime.getTime() !== event.endTime.getTime())
      ) {
        return false;
      }

      if (options?.enforceSpaceConflict && event.status === 'PUBLICADO') {
        const conflict = await findPublishedSpaceConflictTx(tx, {
          buildingId: existing.buildingId,
          specificLocation: existing.specificLocation,
          startTime: existing.startTime,
          endTime: existing.endTime,
          excludeEventId: eventId,
        });
        if (conflict) {
          throw new BusinessRuleException(
            `Conflicto de espacio físico (RN-021): El evento '${conflict.title}' ya está programado en '${existing.specificLocation}' entre ${conflict.startTime.toISOString()} y ${conflict.endTime.toISOString()}.`,
          );
        }
      }

      const updated = await tx.event.updateMany({
        where: { id: eventId, status: expectedStatus },
        data: {
          status: event.status,
          rejectionReason: event.rejectionReason,
          cancellationReason: event.cancellationReason,
        },
      });
      return updated.count === 1;
    });
  }

  async countPendingProposalsByOrganizer(organizerId: string): Promise<number> {
    return this.prisma.event.count({
      where: {
        organizerId,
        status: 'PENDIENTE_APROBACION',
      },
    });
  }

  async findOverlappingEvents(
    buildingId: string,
    specificLocation: string,
    startTime: Date,
    endTime: Date,
    excludeEventId?: string,
  ): Promise<Event[]> {
    const rows = await this.prisma.event.findMany({
      where: {
        buildingId,
        specificLocation: { equals: specificLocation.trim(), mode: 'insensitive' },
        status: 'PUBLICADO',
        startTime: { lt: endTime },
        endTime: { gt: startTime },
        ...(excludeEventId ? { id: { not: excludeEventId } } : {}),
      },
      orderBy: { startTime: 'asc' },
    });

    return rows.map((r) => this.entityMapper.toDomain(r));
  }

  async findByOrganizer(organizerId: string, status?: Event['status']): Promise<Event[]> {
    const rows = await this.prisma.event.findMany({
      where: {
        organizerId,
        ...(status ? { status } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });

    return rows.map((r) => this.entityMapper.toDomain(r));
  }
}

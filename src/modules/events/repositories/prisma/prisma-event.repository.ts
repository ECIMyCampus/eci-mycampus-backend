import type { PrismaClient } from '@prisma/client';
import { ConflictException, ResourceNotFoundException } from '../../../../shared/errors/app.exception';
import { EventEntityMapper } from '../../mappers/event-entity.mapper';
import type { EventStatus } from '../../models/domain/enums';
import type { Event } from '../../models/domain/event';
import type { EventWithStats, RadarCriteria } from '../../models/domain/types';
import type { EventUpdateOptions, IEventLifecyclePort, IEventRepository } from '../event.repository';
import { EventSpecs } from '../spec/event.specs';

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

  async create(event: Event): Promise<Event> {
    const entity = await this.prisma.event.create({ data: this.entityMapper.toCreateData(event) });
    return this.entityMapper.toDomain(entity);
  }

  async update(id: string, event: Event, options?: EventUpdateOptions): Promise<Event> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ maxCapacity: number | null; availableCapacity: number | null }>>`
        SELECT
          "max_capacity" AS "maxCapacity",
          "available_capacity" AS "availableCapacity"
        FROM events_schema.events
        WHERE "id" = ${id}
        FOR UPDATE
      `;
      const existing = locked[0];
      if (!existing) {
        throw new ResourceNotFoundException(`Evento con ID '${id}' no encontrado.`);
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
    const building = await this.prisma.building.findFirst({
      where: { OR: [{ id: buildingId }, { code: buildingId }] },
      select: { isActive: true },
    });
    return building?.isActive === true;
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

  async transitionStatus(event: Event, expectedStatus: EventStatus): Promise<boolean> {
    if (!event.id) return false;
    const updated = await this.prisma.event.updateMany({
      where: { id: event.id, status: expectedStatus },
      data: {
        status: event.status,
        rejectionReason: event.rejectionReason,
        cancellationReason: event.cancellationReason,
      },
    });
    return updated.count === 1;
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
        specificLocation: { equals: specificLocation, mode: 'insensitive' },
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

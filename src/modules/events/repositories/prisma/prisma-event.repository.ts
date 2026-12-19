import type { Prisma, PrismaClient } from '@prisma/client';
import type { TransactionContext } from '../../../../shared/application/unit-of-work';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  InvalidStateException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import {
  runInPrismaTransaction,
  unwrapTransactionClient,
} from '../../../../shared/persistence/prisma-transaction';
import { EventEntityMapper } from '../../mappers/event-entity.mapper';
import type { EventStatus } from '../../models/domain/enums';
import { MAX_EVENT_EXTENSION_MS, type Event } from '../../models/domain/event';
import type { EventWithStats, RadarCriteria } from '../../models/domain/types';
import type {
  EventCreateOptions,
  EventRecipientContact,
  EventTransitionOptions,
  EventUpdateOptions,
  IEventLifecyclePort,
  IEventRepository,
} from '../event.repository';
import { EventSpecs } from '../spec/event.specs';
import {
  enforceOrganizerPendingQuotaTx,
  findPublishedSpaceConflictTx,
  isBuildingActiveTx,
  lockEventRowTx,
  lockEventSpaceTx,
  normalizeEventSpaceLocation,
  resolveActiveBuildingIdTx,
  type PrismaTransactionClient,
} from './event-space-conflict';

async function resolveConfirmedSeatsTx(
  tx: Pick<PrismaTransactionClient, 'eventRegistration'>,
  eventId: string,
  existing: { maxCapacity: number | null; availableCapacity: number | null },
): Promise<number> {
  const activeRegistrations = await tx.eventRegistration.count({
    where: { eventId, status: { in: ['CONFIRMADA', 'ASISTIO'] } },
  });
  const impliedOccupied =
    existing.maxCapacity !== null && existing.availableCapacity !== null
      ? Math.max(0, existing.maxCapacity - existing.availableCapacity)
      : 0;
  return Math.max(activeRegistrations, impliedOccupied);
}

export class PrismaEventRepository implements IEventRepository, IEventLifecyclePort {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly entityMapper: EventEntityMapper,
  ) {}

  async findById(id: string, tx?: TransactionContext): Promise<Event | null> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const entity = await db.event.findUnique({ where: { id } });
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

  async create(event: Event, options?: EventCreateOptions, txContext?: TransactionContext): Promise<Event> {
    return runInPrismaTransaction(this.prisma, txContext, async (tx) => {
      if (options?.pendingProposalQuota) {
        await enforceOrganizerPendingQuotaTx(
          tx,
          options.pendingProposalQuota.organizerId,
          options.pendingProposalQuota.maxPending,
        );
      }

      const buildingTarget = options?.requireActiveBuildingId ?? event.buildingId;
      const resolvedBuildingId = await resolveActiveBuildingIdTx(tx, buildingTarget);

      if (options?.enforceSpaceConflict) {
        await lockEventSpaceTx(tx, resolvedBuildingId, event.specificLocation);

        const conflict = await findPublishedSpaceConflictTx(tx, {
          buildingId: resolvedBuildingId,
          specificLocation: event.specificLocation,
          startTime: event.startTime,
          endTime: event.endTime,
        });
        if (conflict) {
          throw new ConflictException(
            `Conflicto de espacio físico (MC-RN-043): El evento '${conflict.title}' ya está programado en '${event.specificLocation}' entre ${conflict.startTime.toISOString()} y ${conflict.endTime.toISOString()}.`,
          );
        }
      }

      const entity = await tx.event.create({
        data: {
          ...this.entityMapper.toCreateData(event),
          buildingId: resolvedBuildingId,
          stateVersion: 1,
          pendingRescheduleNotice: false,
        },
      });
      return this.entityMapper.toDomain(entity);
    });
  }

  async update(id: string, event: Event, options?: EventUpdateOptions, txContext?: TransactionContext): Promise<Event> {
    return runInPrismaTransaction(this.prisma, txContext, async (tx) => {
      // Lock order: organizer pending quota (if applicable) -> space advisory lock -> event row lock (deadlock-free).
      if (options?.pendingProposalQuota) {
        await enforceOrganizerPendingQuotaTx(
          tx,
          options.pendingProposalQuota.organizerId,
          options.pendingProposalQuota.maxPending,
          id,
        );
      }

      const preResolvedSpaceBuildingId = options?.spaceLockTarget
        ? await resolveActiveBuildingIdTx(tx, options.spaceLockTarget.buildingId)
        : undefined;
      const preResolvedRequiredBuildingId = options?.requireActiveBuildingId
        ? await resolveActiveBuildingIdTx(tx, options.requireActiveBuildingId)
        : undefined;

      if (options?.spaceLockTarget && preResolvedSpaceBuildingId) {
        await lockEventSpaceTx(tx, preResolvedSpaceBuildingId, options.spaceLockTarget.specificLocation);
      }

      await lockEventRowTx(tx, id);
      const existing = await tx.event.findUnique({ where: { id } });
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

      if (options?.expectedSpace) {
        const expectedBuildingId =
          options.expectedSpace.buildingId === existing.buildingId
            ? existing.buildingId
            : await resolveActiveBuildingIdTx(tx, options.expectedSpace.buildingId);
        if (
          existing.buildingId !== expectedBuildingId ||
          normalizeEventSpaceLocation(existing.specificLocation) !==
            normalizeEventSpaceLocation(options.expectedSpace.specificLocation)
        ) {
          throw new ConflictException(
            'El evento fue modificado o reubicado concurrentemente; recarga antes de continuar.',
          );
        }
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

      if (options?.atomicUpdate) {
        const { updates, canPublishDirectly, now } = options.atomicUpdate;
        const targetDomain = this.entityMapper.toDomain(existing);
        const resolvedPatchBuildingId =
          updates.buildingId !== undefined
            ? updates.buildingId === existing.buildingId
              ? existing.buildingId
              : await resolveActiveBuildingIdTx(tx, updates.buildingId)
            : targetDomain.buildingId;

        const nextStart = updates.startTime ?? targetDomain.startTime;
        const nextEnd = updates.endTime ?? targetDomain.endTime;
        const startChanged =
          updates.startTime !== undefined && updates.startTime.getTime() !== targetDomain.startTime.getTime();
        const endChanged =
          updates.endTime !== undefined && updates.endTime.getTime() !== targetDomain.endTime.getTime();
        const buildingChanged = updates.buildingId !== undefined && resolvedPatchBuildingId !== targetDomain.buildingId;
        const locationChanged =
          updates.specificLocation !== undefined &&
          normalizeEventSpaceLocation(updates.specificLocation) !==
            normalizeEventSpaceLocation(targetDomain.specificLocation);
        const modalityChanged = updates.modality !== undefined && updates.modality !== targetDomain.modality;
        const scheduleOrLocationChanged =
          startChanged || endChanged || buildingChanged || locationChanged || modalityChanged;

        if (updates.startTime !== undefined || updates.endTime !== undefined || options.atomicUpdate.submit === true) {
          if (nextEnd <= nextStart) {
            throw new BusinessRuleException('La fecha de finalización debe ser posterior a la fecha de inicio.');
          }
          if (nextEnd <= now) {
            throw new BusinessRuleException('No se puede programar un evento que ya finalizó.');
          }
          if ((startChanged || options.atomicUpdate.submit === true) && nextStart <= now) {
            throw new BusinessRuleException('La nueva fecha de inicio debe ser posterior al momento actual.');
          }
        }

        const resultingRequiresRegistration = updates.requiresRegistration ?? targetDomain.requiresRegistration;
        const resultingMaxCapacity =
          updates.maxCapacity !== undefined ? updates.maxCapacity : targetDomain.maxCapacity;
        if (resultingMaxCapacity !== null && !resultingRequiresRegistration) {
          throw new BusinessRuleException('Solo los eventos con inscripción previa pueden definir un cupo máximo.');
        }

        const { maxCapacity: requestedMaxCapacity, availableCapacity: _ignoredAvailable, ...detailUpdates } = updates;
        targetDomain.updateDetails({
          ...detailUpdates,
          ...(buildingChanged ? { buildingId: resolvedPatchBuildingId } : {}),
        });

        if (
          options.spaceLockTarget &&
          preResolvedSpaceBuildingId &&
          (targetDomain.buildingId !== preResolvedSpaceBuildingId ||
            normalizeEventSpaceLocation(targetDomain.specificLocation) !==
              normalizeEventSpaceLocation(options.spaceLockTarget.specificLocation))
        ) {
          throw new ConflictException(
            'El evento fue modificado o reubicado concurrentemente; recarga antes de continuar.',
          );
        }

        if ((scheduleOrLocationChanged || options.atomicUpdate.submit === true) && !buildingChanged) {
          await resolveActiveBuildingIdTx(tx, targetDomain.buildingId);
        }

        const shouldCheckCapacity =
          options.syncCapacity === true || requestedMaxCapacity !== undefined || updates.requiresRegistration === false;
        let capacitySynced = false;
        if (shouldCheckCapacity) {
          const confirmedCount = await resolveConfirmedSeatsTx(tx, id, existing);

          if (updates.requiresRegistration === false && confirmedCount > 0) {
            throw new ConflictException(
              'No se puede desactivar la inscripción cuando ya existen inscritos confirmados.',
            );
          }

          if (requestedMaxCapacity !== undefined) {
            targetDomain.adjustCapacity(requestedMaxCapacity, confirmedCount);
            capacitySynced = true;
          } else if (updates.requiresRegistration === false && targetDomain.maxCapacity === null) {
            targetDomain.adjustCapacity(null, confirmedCount);
            capacitySynced = true;
          }
        }

        if (scheduleOrLocationChanged) {
          const conflict = await findPublishedSpaceConflictTx(tx, {
            buildingId: targetDomain.buildingId,
            specificLocation: targetDomain.specificLocation,
            startTime: targetDomain.startTime,
            endTime: targetDomain.endTime,
            excludeEventId: id,
          });
          if (conflict) {
            throw new ConflictException(
              `Conflicto de espacio físico (MC-RN-043): El evento '${conflict.title}' ya está programado en '${targetDomain.specificLocation}' entre ${conflict.startTime.toISOString()} y ${conflict.endTime.toISOString()}.`,
            );
          }
          targetDomain.handleScheduleOrLocationChange(canPublishDirectly);
        }

        if (options.atomicUpdate.submit === true) {
          if (!scheduleOrLocationChanged) {
            const conflict = await findPublishedSpaceConflictTx(tx, {
              buildingId: targetDomain.buildingId,
              specificLocation: targetDomain.specificLocation,
              startTime: targetDomain.startTime,
              endTime: targetDomain.endTime,
              excludeEventId: id,
            });
            if (conflict) {
              throw new ConflictException(
                `Conflicto de espacio físico (MC-RN-043): El evento '${conflict.title}' ya está programado en '${targetDomain.specificLocation}' entre ${conflict.startTime.toISOString()} y ${conflict.endTime.toISOString()}.`,
              );
            }
          }
          targetDomain.submit(canPublishDirectly);
        }

        const statusChanged = targetDomain.status !== existing.status;
        const shouldIncrementState =
          scheduleOrLocationChanged || statusChanged || options.incrementStateVersion === true;
        const nextPendingRescheduleNotice =
          existing.status === 'PUBLICADO' && targetDomain.status === 'PENDIENTE_APROBACION' && scheduleOrLocationChanged
            ? true
            : targetDomain.status === 'PUBLICADO'
              ? false
              : existing.pendingRescheduleNotice;

        const entity = await tx.event.update({
          where: { id },
          data: {
            ...this.entityMapper.toUpdateData(targetDomain, capacitySynced),
            pendingRescheduleNotice: nextPendingRescheduleNotice,
            ...(shouldIncrementState ? { stateVersion: { increment: 1 } } : {}),
          },
        });
        options.onUpdated?.({
          previousStatus: existing.status as EventStatus,
          newStatus: entity.status as EventStatus,
          scheduleOrLocationChanged,
          stateVersion: entity.stateVersion,
          pendingRescheduleNotice: entity.pendingRescheduleNotice,
          wasPendingRescheduleNotice: existing.pendingRescheduleNotice,
        });
        return this.entityMapper.toDomain(entity);
      }

      const resolvedTargetBuildingId = preResolvedRequiredBuildingId ?? event.buildingId;
      const targetBuildingId =
        resolvedTargetBuildingId === existing.buildingId
          ? existing.buildingId
          : await resolveActiveBuildingIdTx(tx, resolvedTargetBuildingId);

      if (
        options?.spaceConflictCheck &&
        (options.spaceConflictCheck.onlyWhenPublished !== true || event.status === 'PUBLICADO')
      ) {
        const conflictStart = options.spaceConflictCheck.usePreviousEndAsStart
          ? existing.endTime
          : (options.spaceConflictCheck.startTime ?? event.startTime);
        const conflict = await findPublishedSpaceConflictTx(tx, {
          buildingId: targetBuildingId,
          specificLocation: event.specificLocation,
          startTime: conflictStart,
          endTime: options.spaceConflictCheck.endTime,
          excludeEventId: id,
        });
        if (conflict) {
          throw new ConflictException(
            `Conflicto de espacio físico (MC-RN-043): El evento '${conflict.title}' ya está programado en '${event.specificLocation}' entre ${conflict.startTime.toISOString()} y ${conflict.endTime.toISOString()}.`,
          );
        }
      }

      const syncCapacity = options?.syncCapacity === true;
      if (syncCapacity) {
        const confirmedCount = await resolveConfirmedSeatsTx(tx, id, existing);

        if (event.maxCapacity !== null && event.maxCapacity < confirmedCount) {
          throw new ConflictException(
            'El cupo máximo no puede ser menor que los inscritos confirmados actuales.',
          );
        }

        event.adjustCapacity(event.maxCapacity, confirmedCount);
      }

      const buildingOrLocationChanged =
        targetBuildingId !== existing.buildingId ||
        normalizeEventSpaceLocation(event.specificLocation) !== normalizeEventSpaceLocation(existing.specificLocation);
      const scheduleOrLocationChanged =
        buildingOrLocationChanged ||
        event.startTime.getTime() !== existing.startTime.getTime() ||
        event.endTime.getTime() !== existing.endTime.getTime() ||
        event.modality !== existing.modality;
      const shouldIncrementState =
        Boolean(options?.extendValidation) ||
        scheduleOrLocationChanged ||
        event.status !== existing.status ||
        options?.incrementStateVersion === true;
      const nextPendingRescheduleNotice =
        existing.status === 'PUBLICADO' && event.status === 'PENDIENTE_APROBACION' && buildingOrLocationChanged
          ? true
          : event.status === 'PUBLICADO' && buildingOrLocationChanged
            ? false
            : existing.pendingRescheduleNotice;

      const entity = await tx.event.update({
        where: { id },
        data: {
          ...this.entityMapper.toUpdateData(event, syncCapacity),
          buildingId: targetBuildingId,
          pendingRescheduleNotice: nextPendingRescheduleNotice,
          ...(shouldIncrementState ? { stateVersion: { increment: 1 } } : {}),
        },
      });
      options?.onUpdated?.({
        previousStatus: existing.status as EventStatus,
        newStatus: entity.status as EventStatus,
        scheduleOrLocationChanged,
        stateVersion: entity.stateVersion,
        pendingRescheduleNotice: entity.pendingRescheduleNotice,
        wasPendingRescheduleNotice: existing.pendingRescheduleNotice,
      });
      return this.entityMapper.toDomain(entity);
    });
  }

  async isBuildingActive(buildingId: string, tx?: TransactionContext): Promise<boolean> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    return isBuildingActiveTx(db, buildingId);
  }

  async findActiveApproverIds(tx?: TransactionContext): Promise<string[]> {
    const recipients = await this.findActiveApproverRecipients(undefined, tx);
    return recipients.map((r) => r.id);
  }

  async findActiveApproverRecipients(
    excludeUserId?: string,
    tx?: TransactionContext,
  ): Promise<EventRecipientContact[]> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const rows = await db.userCapability.findMany({
      where: {
        capability: 'APROBADOR',
        user: {
          isActive: true,
          ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
          NOT: { email: { startsWith: 'anonymized_' } },
        },
      },
      select: {
        userId: true,
        user: { select: { email: true } },
      },
    });
    const byId = new Map<string, EventRecipientContact>();
    for (const row of rows) {
      if (!byId.has(row.userId)) {
        byId.set(row.userId, { id: row.userId, email: row.user.email });
      }
    }
    return [...byId.values()];
  }

  async findConfirmedAttendeeRecipients(
    eventId: string,
    tx?: TransactionContext,
  ): Promise<EventRecipientContact[]> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const rows = await db.eventRegistration.findMany({
      where: {
        eventId,
        status: 'CONFIRMADA',
        user: {
          isActive: true,
          NOT: { email: { startsWith: 'anonymized_' } },
        },
      },
      select: {
        userId: true,
        user: { select: { email: true } },
      },
    });
    return rows.map((row) => ({ id: row.userId, email: row.user.email }));
  }

  async findOrganizerRecipient(
    organizerId: string,
    tx?: TransactionContext,
  ): Promise<EventRecipientContact | null> {
    const db = tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
    const row = await db.user.findUnique({
      where: { id: organizerId },
      select: { id: true, email: true, isActive: true },
    });
    if (!row || !row.isActive || row.email.startsWith('anonymized_')) {
      return null;
    }
    return { id: row.id, email: row.email };
  }

  async updateStatus(event: Event, txContext?: TransactionContext): Promise<Event> {
    const db = txContext
      ? unwrapTransactionClient<Prisma.TransactionClient>(txContext)
      : this.prisma;
    const entity = await db.event.update({
      where: { id: event.id },
      data: {
        ...this.entityMapper.toStatusUpdateData(event),
        ...(event.status === 'CANCELADO' || event.status === 'ARCHIVADO'
          ? { isFeatured: false, pendingRescheduleNotice: false }
          : {}),
        stateVersion: { increment: 1 },
      },
    });
    return this.entityMapper.toDomain(entity);
  }

  async transitionStatus(
    event: Event,
    expectedStatus: EventStatus,
    options?: EventTransitionOptions,
    txContext?: TransactionContext,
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

    if (txContext === undefined && !options?.enforceSpaceConflict && !options?.requireStartAfter && !selfOrganizerId) {
      const updated = await this.prisma.event.updateMany({
        where: { id: eventId, status: expectedStatus },
        data: {
          status: event.status,
          rejectionReason: event.rejectionReason,
          cancellationReason: event.cancellationReason,
          stateVersion: { increment: 1 },
          ...(event.status === 'CANCELADO' || event.status === 'ARCHIVADO' ? { isFeatured: false } : {}),
          ...(event.status === 'PUBLICADO' || event.status === 'CANCELADO' || event.status === 'ARCHIVADO'
            ? { pendingRescheduleNotice: false }
            : {}),
        },
      });
      return updated.count === 1;
    }

    return runInPrismaTransaction(this.prisma, txContext, async (tx) => {
      if (options?.enforceSpaceConflict) {
        await lockEventSpaceTx(tx, event.buildingId, event.specificLocation);
      }

      await lockEventRowTx(tx, eventId);
      const existing = await tx.event.findUnique({
        where: { id: eventId },
        select: {
          title: true,
          status: true,
          organizerId: true,
          organizer: { select: { email: true } },
          buildingId: true,
          specificLocation: true,
          startTime: true,
          endTime: true,
          modality: true,
          stateVersion: true,
          pendingRescheduleNotice: true,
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
          throw new ConflictException(
            `Conflicto de espacio físico (MC-RN-043): El evento '${conflict.title}' ya está programado en '${existing.specificLocation}' entre ${conflict.startTime.toISOString()} y ${conflict.endTime.toISOString()}.`,
          );
        }
      }

      const nextStateVersion = existing.stateVersion + 1;
      const wasPendingRescheduleNotice = existing.pendingRescheduleNotice;

      const updated = await tx.event.updateMany({
        where: { id: eventId, status: expectedStatus },
        data: {
          status: event.status,
          rejectionReason: event.rejectionReason,
          cancellationReason: event.cancellationReason,
          stateVersion: { increment: 1 },
          ...(event.status === 'CANCELADO' || event.status === 'ARCHIVADO' ? { isFeatured: false } : {}),
          ...(event.status === 'PUBLICADO' || event.status === 'CANCELADO' || event.status === 'ARCHIVADO'
            ? { pendingRescheduleNotice: false }
            : {}),
        },
      });
      if (updated.count === 1) {
        options?.onTransitioned?.({
          eventId,
          title: existing.title,
          organizerId: existing.organizerId,
          organizerEmail: existing.organizer.email,
          stateVersion: nextStateVersion,
          wasPendingRescheduleNotice,
          startTime: existing.startTime,
          endTime: existing.endTime,
          buildingId: existing.buildingId,
          specificLocation: existing.specificLocation,
          modality: existing.modality,
        });
      }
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

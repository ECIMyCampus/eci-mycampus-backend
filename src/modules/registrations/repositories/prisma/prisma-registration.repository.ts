import type { PrismaClient, RegistrationStatus } from '@prisma/client';
import type { TransactionContext } from '../../../../shared/application/unit-of-work';
import {
  ConflictException,
  UnauthorizedException,
} from '../../../../shared/errors/app.exception';
import { runInPrismaTransaction } from '../../../../shared/persistence/prisma-transaction';
import { getAuditCorrelationFields } from '../../../../shared/persistence/prisma-audit-correlation';
import {
  assertCancellationAllowed,
  assertEventAllowsRegistration,
  assertEventExistsForCancellation,
  type RegistrationEventSnapshot,
} from '../../models/domain/registration-rules';
import type {
  AttendeeItemDTO,
  FavoriteItemDTO,
  RegistrationResponseDTO,
} from '../../models/dto/response/registration.response.dto';
import type {
  CancelRegistrationOutcome,
  CancelRegistrationRepoParams,
  EventRegistrationDetails,
  IRegistrationRepository,
  ReserveSeatOutcome,
  ReserveSeatRepoParams,
} from '../registration.repository';

interface LockedEventRow extends RegistrationEventSnapshot {
  buildingId: string;
  specificLocation: string;
}

const REGISTRATION_EVENT_INCLUDE = {
  event: {
    select: {
      title: true,
      startTime: true,
      endTime: true,
      buildingId: true,
      specificLocation: true,
    },
  },
} as const;

export class PrismaRegistrationRepository implements IRegistrationRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findEventForRegistration(eventId: string): Promise<EventRegistrationDetails | null> {
    const row = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        title: true,
        status: true,
        accessType: true,
        requiresRegistration: true,
        facultyId: true,
        startTime: true,
        endTime: true,
        maxCapacity: true,
        availableCapacity: true,
        organizerId: true,
      },
    });

    if (!row) return null;

    return {
      id: row.id,
      title: row.title,
      status: row.status,
      accessType: row.accessType,
      requiresRegistration: row.requiresRegistration,
      facultyId: row.facultyId,
      startTime: row.startTime,
      endTime: row.endTime,
      maxCapacity: row.maxCapacity,
      availableCapacity: row.availableCapacity,
      organizerId: row.organizerId,
    };
  }

  async findUserRegistration(eventId: string, userId: string): Promise<RegistrationResponseDTO | null> {
    const row = await this.prisma.eventRegistration.findUnique({
      where: { eventId_userId: { eventId, userId } },
      include: REGISTRATION_EVENT_INCLUDE,
    });

    if (!row) return null;

    return {
      id: row.id,
      eventId: row.eventId,
      userId: row.userId,
      status: row.status,
      registeredAt: row.registeredAt.toISOString(),
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      eventTitle: row.event.title,
      startTime: row.event.startTime.toISOString(),
      endTime: row.event.endTime.toISOString(),
      buildingId: row.event.buildingId,
      specificLocation: row.event.specificLocation,
    };
  }

  private async lockEventForRegistration(
    tx: Pick<PrismaClient, '$queryRaw'>,
    eventId: string,
  ): Promise<LockedEventRow | null> {
    const rows = await tx.$queryRaw<LockedEventRow[]>`
      SELECT
        "id",
        "title",
        "status"::text AS "status",
        "access_type"::text AS "accessType",
        "requires_registration" AS "requiresRegistration",
        "faculty_id" AS "facultyId",
        "start_time" AS "startTime",
        "end_time" AS "endTime",
        "building_id" AS "buildingId",
        "specific_location" AS "specificLocation",
        "max_capacity" AS "maxCapacity",
        "available_capacity" AS "availableCapacity",
        "organizer_id" AS "organizerId"
      FROM events_schema.events
      WHERE "id" = ${eventId}
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  private async lockActiveUserInTx(
    tx: Pick<PrismaClient, '$queryRaw'>,
    userId: string,
  ): Promise<{ facultyId: string | null; affiliation: string | null }> {
    // Lock user BEFORE locking event to preserve strict DAG lock order (users -> events -> event_registrations).
    const userRows = await tx.$queryRaw<
      Array<{ isActive: boolean; facultyId: string | null; affiliation: string | null }>
    >`
      SELECT
        u."is_active" AS "isActive",
        u."affiliation"::text AS "affiliation",
        p."faculty_id" AS "facultyId"
      FROM auth_schema.users AS u
      LEFT JOIN auth_schema.user_profiles AS p ON p."user_id" = u."id"
      WHERE u."id" = ${userId}
      FOR SHARE OF u
    `;
    if (userRows.length === 0 || !userRows[0].isActive) {
      throw new UnauthorizedException('Sesión revocada o cuenta inactiva.');
    }
    return { facultyId: userRows[0].facultyId, affiliation: userRows[0].affiliation };
  }

  async reserveSeat(params: ReserveSeatRepoParams, txContext?: TransactionContext): Promise<ReserveSeatOutcome> {
    return runInPrismaTransaction(this.prisma, txContext, async (tx) => {
      const { facultyId: attendeeFacultyId, affiliation: attendeeAffiliation } = await this.lockActiveUserInTx(
        tx,
        params.userId,
      );

      const lockedEvent = await this.lockEventForRegistration(tx, params.eventId);
      assertEventAllowsRegistration(
        lockedEvent,
        params.eventId,
        params.userId,
        attendeeFacultyId,
        params.now,
        attendeeAffiliation,
      );

      const existingRows = await tx.$queryRaw<Array<{ id: string; status: string }>>`
        SELECT "id", "status"::text AS "status"
        FROM events_schema.event_registrations
        WHERE "event_id" = ${params.eventId} AND "user_id" = ${params.userId}
        FOR UPDATE
      `;
      const existing = existingRows[0] ?? null;

      if (existing && (existing.status === 'CONFIRMADA' || existing.status === 'ASISTIO')) {
        throw new ConflictException('Ya tienes una inscripción activa para este evento.');
      }

      if (lockedEvent.maxCapacity !== null) {
        if (lockedEvent.availableCapacity === null || lockedEvent.availableCapacity <= 0) {
          throw new ConflictException('Lo sentimos, los cupos para este evento se encuentran totalmente agotados.');
        }

        const updated = await tx.event.updateMany({
          where: {
            id: params.eventId,
            status: 'PUBLICADO',
            availableCapacity: { gt: 0 },
          },
          data: {
            availableCapacity: { decrement: 1 },
          },
        });

        if (updated.count === 0) {
          throw new ConflictException('Lo sentimos, los cupos para este evento se encuentran totalmente agotados.');
        }
      }

      const record =
        existing && existing.status === 'CANCELADA'
          ? await tx.eventRegistration.update({
              where: { id: existing.id },
              data: {
                status: 'CONFIRMADA',
                registeredAt: params.now,
                cancelledAt: null,
                reminderSentAt: null,
                cycleCount: { increment: 1 },
              },
              include: REGISTRATION_EVENT_INCLUDE,
            })
          : await tx.eventRegistration.create({
              data: {
                eventId: params.eventId,
                userId: params.userId,
                status: 'CONFIRMADA',
                registeredAt: params.now,
                cycleCount: 1,
              },
              include: REGISTRATION_EVENT_INCLUDE,
            });

      return {
        cycleCount: record.cycleCount,
        registration: {
          id: record.id,
          eventId: record.eventId,
          userId: record.userId,
          status: record.status,
          registeredAt: record.registeredAt.toISOString(),
          cancelledAt: record.cancelledAt?.toISOString() ?? null,
          eventTitle: record.event.title,
          startTime: record.event.startTime.toISOString(),
          endTime: record.event.endTime.toISOString(),
          buildingId: record.event.buildingId,
          specificLocation: record.event.specificLocation,
        },
      };
    });
  }

  async cancelRegistration(
    params: CancelRegistrationRepoParams,
    txContext?: TransactionContext,
  ): Promise<CancelRegistrationOutcome> {
    return runInPrismaTransaction(this.prisma, txContext, async (tx) => {
      await this.lockActiveUserInTx(tx, params.userId);
      const lockedEvent = await this.lockEventForRegistration(tx, params.eventId);
      assertEventExistsForCancellation(lockedEvent, params.eventId, params.userId);

      const existingRows = await tx.$queryRaw<Array<{ id: string; status: string; cycleCount: number }>>`
        SELECT "id", "status"::text AS "status", "cycle_count" AS "cycleCount"
        FROM events_schema.event_registrations
        WHERE "event_id" = ${params.eventId} AND "user_id" = ${params.userId}
        FOR UPDATE
      `;
      const existing = existingRows[0] ?? null;

      assertCancellationAllowed(existing?.status ?? null, lockedEvent.startTime, params.now);

      const updated = await tx.eventRegistration.updateMany({
        where: {
          id: existing!.id,
          status: 'CONFIRMADA',
        },
        data: {
          status: 'CANCELADA',
          cancelledAt: params.now,
        },
      });

      const canReleaseCapacity =
        updated.count === 1 &&
        lockedEvent.maxCapacity !== null &&
        lockedEvent.availableCapacity !== null &&
        (lockedEvent.status === 'PUBLICADO' || lockedEvent.status === 'PENDIENTE_APROBACION');

      if (canReleaseCapacity) {
        await tx.$executeRaw`
          UPDATE events_schema.events
          SET "available_capacity" = LEAST("max_capacity", "available_capacity" + 1)
          WHERE "id" = ${params.eventId}
            AND "status" IN (
              'PUBLICADO'::"events_schema"."EventStatus",
              'PENDIENTE_APROBACION'::"events_schema"."EventStatus"
            )
            AND "max_capacity" IS NOT NULL
            AND "available_capacity" IS NOT NULL
            AND "available_capacity" < "max_capacity"
        `;
      }

      return {
        registrationId: existing!.id,
        eventTitle: lockedEvent.title,
        releasedSeat: Boolean(canReleaseCapacity),
        cycleCount: existing!.cycleCount,
      };
    });
  }

  async findUserItinerary(userId: string, status?: string): Promise<RegistrationResponseDTO[]> {
    const rows = await this.prisma.eventRegistration.findMany({
      where: {
        userId,
        ...(status ? { status: status as RegistrationStatus } : {}),
      },
      include: {
        event: {
          select: {
            title: true,
            status: true,
            cancellationReason: true,
            startTime: true,
            endTime: true,
            buildingId: true,
            specificLocation: true,
          },
        },
      },
      orderBy: { registeredAt: 'desc' },
    });

    return rows.map((r) => ({
      id: r.id,
      eventId: r.eventId,
      userId: r.userId,
      status: r.status,
      registeredAt: r.registeredAt.toISOString(),
      cancelledAt: r.cancelledAt?.toISOString() ?? null,
      eventTitle: r.event.title,
      eventStatus: r.event.status,
      cancellationReason: r.event.cancellationReason,
      startTime: r.event.startTime.toISOString(),
      endTime: r.event.endTime.toISOString(),
      buildingId: r.event.buildingId,
      specificLocation: r.event.specificLocation,
    }));
  }

  async findAttendeesByEvent(eventId: string): Promise<{
    event: { id: string; title: string; organizerId: string };
    attendees: AttendeeItemDTO[];
  } | null> {
    const evt = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, title: true, organizerId: true },
    });

    if (!evt) return null;

    const registrations = await this.prisma.eventRegistration.findMany({
      where: { eventId, status: { in: ['CONFIRMADA', 'ASISTIO'] } },
      orderBy: { registeredAt: 'asc' },
    });

    const userIds = registrations.map((r) => r.userId);

    const [users, profiles] = await Promise.all([
      this.prisma.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, email: true },
      }),
      this.prisma.userProfile.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, fullName: true },
      }),
    ]);

    const userMap = new Map(users.map((u) => [u.id, u.email]));
    const profileMap = new Map(profiles.map((p) => [p.userId, p.fullName]));

    const attendees: AttendeeItemDTO[] = registrations.map((r) => ({
      registrationId: r.id,
      userId: r.userId,
      fullName: profileMap.get(r.userId) ?? 'Estudiante',
      email: userMap.get(r.userId) ?? 'estudiante@escuelaing.edu.co',
      status: r.status,
      registeredAt: r.registeredAt.toISOString(),
    }));

    return {
      event: evt,
      attendees,
    };
  }

  async recordAttendeesExportAudit(params: {
    eventId: string;
    actorId: string;
    totalAttendees: number;
    ipAddress: string;
  }): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        actorId: params.actorId,
        action: 'ATTENDEES_EXPORTED',
        targetEntity: 'Event',
        targetId: params.eventId,
        payload: {
          totalAttendees: params.totalAttendees,
          format: 'csv',
        },
        ipAddress: params.ipAddress,
        ...getAuditCorrelationFields(),
      },
    });
  }

  async addFavorite(eventId: string, userId: string): Promise<void> {
    await this.prisma.eventFavorite.upsert({
      where: { eventId_userId: { eventId, userId } },
      create: { eventId, userId },
      update: {},
    });
  }

  async removeFavorite(eventId: string, userId: string): Promise<void> {
    await this.prisma.eventFavorite.deleteMany({
      where: { eventId, userId },
    });
  }

  async findUserFavorites(userId: string): Promise<FavoriteItemDTO[]> {
    const rows = await this.prisma.eventFavorite.findMany({
      where: { userId },
      include: {
        event: {
          select: {
            title: true,
            category: true,
            status: true,
            startTime: true,
            endTime: true,
            buildingId: true,
            specificLocation: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return rows.map((r) => ({
      id: r.id,
      eventId: r.eventId,
      title: r.event.title,
      category: r.event.category,
      eventStatus: r.event.status,
      startTime: r.event.startTime.toISOString(),
      endTime: r.event.endTime.toISOString(),
      buildingId: r.event.buildingId,
      specificLocation: r.event.specificLocation,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}

import type { PrismaClient, RegistrationStatus } from '@prisma/client';
import { ConflictException } from '../../../../shared/errors/app.exception';
import type {
  AttendeeItemDTO,
  FavoriteItemDTO,
  RegistrationResponseDTO,
} from '../../models/dto/response/registration.response.dto';
import type {
  EventRegistrationDetails,
  IRegistrationRepository,
} from '../registration.repository';

export class PrismaRegistrationRepository implements IRegistrationRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findEventForRegistration(eventId: string): Promise<EventRegistrationDetails | null> {
    const row = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        title: true,
        status: true,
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
      include: { event: { select: { title: true, startTime: true, endTime: true, buildingId: true, specificLocation: true } } },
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

  async reserveSeat(
    eventId: string,
    userId: string,
    hasLimitedCapacity: boolean,
  ): Promise<RegistrationResponseDTO | null> {
    return this.prisma.$transaction(async (tx) => {
      // 1. Verificar si ya existe inscripción activa (RF-INS-02)
      const existing = await tx.eventRegistration.findUnique({
        where: { eventId_userId: { eventId, userId } },
      });

      if (existing && existing.status === 'CONFIRMADA') {
        throw new ConflictException('El usuario ya cuenta con una inscripción activa en este evento (RF-INS-02).');
      }

      // 2. Control atómico de aforo con serialización a nivel de fila (RN-005, RN-023, RNF-CAP-01)
      if (hasLimitedCapacity) {
        const updated = await tx.event.updateMany({
          where: {
            id: eventId,
            status: 'PUBLICADO',
            availableCapacity: { gt: 0 },
          },
          data: {
            availableCapacity: { decrement: 1 },
          },
        });

        if (updated.count === 0) {
          // Cupos agotados
          return null;
        }
      }

      // 3. Crear o reactivar la inscripción
      let record;
      if (existing && existing.status === 'CANCELADA') {
        record = await tx.eventRegistration.update({
          where: { eventId_userId: { eventId, userId } },
          data: {
            status: 'CONFIRMADA',
            registeredAt: new Date(),
            cancelledAt: null,
          },
          include: {
            event: {
              select: {
                title: true,
                startTime: true,
                endTime: true,
                buildingId: true,
                specificLocation: true,
              },
            },
          },
        });
      } else {
        record = await tx.eventRegistration.create({
          data: {
            eventId,
            userId,
            status: 'CONFIRMADA',
          },
          include: {
            event: {
              select: {
                title: true,
                startTime: true,
                endTime: true,
                buildingId: true,
                specificLocation: true,
              },
            },
          },
        });
      }

      return {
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
      };
    });
  }

  async cancelRegistration(eventId: string, userId: string, hasLimitedCapacity: boolean): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.eventRegistration.updateMany({
        where: {
          eventId,
          userId,
          status: 'CONFIRMADA',
        },
        data: {
          status: 'CANCELADA',
          cancelledAt: new Date(),
        },
      });

      // Atomic, idempotent seat release capped at maxCapacity (`RN-023`, `MC-RN-035`)
      if (updated.count === 1 && hasLimitedCapacity) {
        await tx.$executeRaw`
          UPDATE events_schema.events
          SET "available_capacity" = LEAST("max_capacity", "available_capacity" + 1)
          WHERE "id" = ${eventId}
            AND "max_capacity" IS NOT NULL
            AND "available_capacity" IS NOT NULL
            AND "available_capacity" < "max_capacity"
        `;
      }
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
      startTime: r.event.startTime.toISOString(),
      endTime: r.event.endTime.toISOString(),
      buildingId: r.event.buildingId,
      specificLocation: r.event.specificLocation,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}

import type { PrismaClient } from '@prisma/client';
import { getAuditCorrelationFields } from '../../../../shared/persistence/prisma-audit-correlation';
import type {
  CheckinRegistrationWithEvent,
  ICheckinRepository,
  MarkCheckinAttendanceParams,
} from '../checkin.repository';

export class PrismaCheckinRepository implements ICheckinRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findRegistrationWithEventById(registrationId: string): Promise<CheckinRegistrationWithEvent | null> {
    const reg = await this.prisma.eventRegistration.findUnique({
      where: { id: registrationId },
      select: {
        id: true,
        eventId: true,
        userId: true,
        status: true,
        event: {
          select: {
            id: true,
            title: true,
            organizerId: true,
            status: true,
            startTime: true,
            endTime: true,
            originalEndTime: true,
          },
        },
      },
    });

    if (!reg) return null;

    return {
      id: reg.id,
      eventId: reg.eventId,
      userId: reg.userId,
      status: reg.status,
      event: {
        id: reg.event.id,
        title: reg.event.title,
        organizerId: reg.event.organizerId,
        status: reg.event.status,
        startTime: reg.event.startTime,
        endTime: reg.event.endTime,
        originalEndTime: reg.event.originalEndTime,
      },
    };
  }

  async markAttendanceWithAudit(params: MarkCheckinAttendanceParams): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.eventRegistration.updateMany({
        where: { id: params.registrationId, status: 'CONFIRMADA' },
        data: { status: 'ASISTIO' },
      });

      if (updated.count === 0) {
        return false;
      }

      await tx.auditLog.create({
        data: {
          actorId: params.actorId,
          action: 'CHECKIN_SCANNED',
          targetEntity: 'EventRegistration',
          targetId: params.registrationId,
          payload: {
            eventId: params.eventId,
            previousStatus: params.previousStatus,
            newStatus: 'ASISTIO',
          },
          ipAddress: params.ipAddress,
          ...getAuditCorrelationFields(),
        },
      });

      return true;
    });
  }

  async findAttendeeFullName(userId: string): Promise<string | null> {
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { fullName: true },
    });
    return profile?.fullName ?? null;
  }
}

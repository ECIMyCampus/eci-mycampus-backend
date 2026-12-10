import type { PrismaClient } from '@prisma/client';
import { EventEntityMapper } from '../../mappers/event-entity.mapper';
import type { Registration } from '../../models/domain/types';
import type { IRegistrationRepository } from '../event.repository';

export class PrismaRegistrationRepository implements IRegistrationRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly entityMapper: EventEntityMapper,
  ) {}

  async findByEventAndUser(eventId: string, userId: string): Promise<Registration | null> {
    const entity = await this.prisma.eventRegistration.findUnique({
      where: { eventId_userId: { eventId, userId } },
    });
    return entity ? this.entityMapper.toRegistrationDomain(entity) : null;
  }

  async countActiveByEvent(eventId: string): Promise<number> {
    return this.prisma.eventRegistration.count({
      where: {
        eventId,
        status: { in: ['CONFIRMADA', 'ASISTIO'] },
      },
    });
  }
}


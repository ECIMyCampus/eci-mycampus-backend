import type { PrismaClient } from '@prisma/client';
import type { AnalyticsDashboardData, IAnalyticsRepository } from '../analytics.repository';

export class PrismaAnalyticsRepository implements IAnalyticsRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async getDashboardData(): Promise<AnalyticsDashboardData> {
    const [publishedEvents, registrations, faculties] = await Promise.all([
      this.prisma.event.findMany({
        where: { status: 'PUBLICADO' },
        select: {
          id: true,
          category: true,
          facultyId: true,
          maxCapacity: true,
          availableCapacity: true,
        },
      }),
      this.prisma.eventRegistration.findMany({
        select: {
          id: true,
          eventId: true,
          status: true,
        },
      }),
      this.prisma.faculty.findMany({
        select: { id: true, name: true },
      }),
    ]);

    return {
      publishedEvents,
      registrations,
      faculties,
    };
  }
}

import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { createAnalyticsModule } from '../../../src/modules/analytics/module';
import type { IAnalyticsRepository } from '../../../src/modules/analytics/repositories/analytics.repository';
import { PrismaAnalyticsRepository } from '../../../src/modules/analytics/repositories/prisma/prisma-analytics.repository';

describe('PrismaAnalyticsRepository SQL GROUP BY & Analytics Module DI (PR-6.2)', () => {
  it('runs 4 bounded SQL aggregate queries (never findMany) and applies optional from/to filters in SQL', async () => {
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([{ totalPublishedEvents: 3, averageCapacityOccupancy: 65 }])
      .mockResolvedValueOnce([{ totalRegistrations: 5, totalAttendeesCheckedIn: 3 }])
      .mockResolvedValueOnce([
        { category: 'ACADEMICO', count: 2 },
        { category: 'CULTURAL', count: 1 },
      ])
      .mockResolvedValueOnce([
        {
          facultyId: 'fac-1',
          facultyName: 'Ingeniería de Sistemas',
          totalRegistrations: 4,
          totalCheckedIn: 2,
        },
      ]);
    const eventFindMany = vi.fn();
    const registrationFindMany = vi.fn();

    const prismaStub = {
      $queryRaw: queryRaw,
      event: { findMany: eventFindMany },
      eventRegistration: { findMany: registrationFindMany },
    } as unknown as PrismaClient;

    const repository = new PrismaAnalyticsRepository(prismaStub);
    const from = new Date('2026-01-01T05:00:00.000Z');
    const to = new Date('2026-12-31T04:59:59.999Z');
    const data = await repository.getDashboardAggregates({ from, to });

    expect(eventFindMany).not.toHaveBeenCalled();
    expect(registrationFindMany).not.toHaveBeenCalled();
    expect(queryRaw).toHaveBeenCalledTimes(4);

    const sqlTexts = queryRaw.mock.calls.map((call) => (call[0] as { strings: string[] }).strings.join('?'));
    expect(sqlTexts[0]).toContain('AVG(');
    expect(sqlTexts[0]).toContain('e."start_time" >=');
    expect(sqlTexts[0]).toContain('e."start_time" <=');
    expect(sqlTexts[1]).toContain('FILTER (');
    expect(sqlTexts[2]).toContain('GROUP BY e."category"');
    expect(sqlTexts[3]).toContain('GROUP BY f."id", f."name"');
    expect(sqlTexts[3]).toContain('LEFT JOIN "events_schema"."events" e');

    expect(data).toEqual({
      totalPublishedEvents: 3,
      totalRegistrations: 5,
      totalAttendeesCheckedIn: 3,
      averageCapacityOccupancy: 65,
      eventsByCategory: [
        { category: 'ACADEMICO', count: 2 },
        { category: 'CULTURAL', count: 1 },
      ],
      attendanceByFaculty: [
        {
          facultyId: 'fac-1',
          facultyName: 'Ingeniería de Sistemas',
          totalRegistrations: 4,
          totalCheckedIn: 2,
        },
      ],
    });
  });

  it('returns safe zeroes when aggregate queries return empty rows and propagates DB errors', async () => {
    const emptyRepo = new PrismaAnalyticsRepository({
      $queryRaw: vi.fn().mockResolvedValue([]),
    } as unknown as PrismaClient);
    await expect(emptyRepo.getDashboardAggregates()).resolves.toEqual({
      totalPublishedEvents: 0,
      totalRegistrations: 0,
      totalAttendeesCheckedIn: 0,
      averageCapacityOccupancy: 0,
      eventsByCategory: [],
      attendanceByFaculty: [],
    });

    const failingRepo = new PrismaAnalyticsRepository({
      $queryRaw: vi.fn().mockRejectedValue(new Error('DB read timeout')),
    } as unknown as PrismaClient);
    await expect(failingRepo.getDashboardAggregates()).rejects.toThrow('DB read timeout');
  });

  it('validates dependencies in createAnalyticsModule (explicit DI and fail-fast without prisma/repository)', () => {
    const mockRepo: IAnalyticsRepository = {
      getDashboardAggregates: vi.fn().mockResolvedValue({
        totalPublishedEvents: 0,
        totalRegistrations: 0,
        totalAttendeesCheckedIn: 0,
        averageCapacityOccupancy: 0,
        eventsByCategory: [],
        attendanceByFaculty: [],
      }),
    };

    const appModule = createAnalyticsModule({ analyticsRepository: mockRepo });
    expect(appModule.prefix).toBe('/api/v1/analytics');

    expect(() => createAnalyticsModule({})).toThrow(
      'Analytics module requires either analyticsRepository or prisma.',
    );
  });
});

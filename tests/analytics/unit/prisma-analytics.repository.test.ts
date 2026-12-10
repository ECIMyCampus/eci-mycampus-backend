import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { createAnalyticsModule } from '../../../src/modules/analytics/module';
import type { IAnalyticsRepository } from '../../../src/modules/analytics/repositories/analytics.repository';
import { PrismaAnalyticsRepository } from '../../../src/modules/analytics/repositories/prisma/prisma-analytics.repository';

describe('PrismaAnalyticsRepository & Analytics Module DI (PR-2.4)', () => {
  it('consulta eventos publicados, inscripciones y facultades mapeando AnalyticsDashboardData', async () => {
    const publishedEvents = [
      {
        id: 'evt-1',
        category: 'ACADEMICO',
        facultyId: 'fac-1',
        maxCapacity: 40,
        availableCapacity: 15,
      },
    ];
    const registrations = [{ id: 'reg-1', eventId: 'evt-1', status: 'ASISTIO' }];
    const faculties = [{ id: 'fac-1', name: 'Ingeniería de Sistemas' }];

    const eventFindMany = vi.fn().mockResolvedValue(publishedEvents);
    const registrationFindMany = vi.fn().mockResolvedValue(registrations);
    const facultyFindMany = vi.fn().mockResolvedValue(faculties);

    const prismaStub = {
      event: { findMany: eventFindMany },
      eventRegistration: { findMany: registrationFindMany },
      faculty: { findMany: facultyFindMany },
    } as unknown as PrismaClient;

    const repository = new PrismaAnalyticsRepository(prismaStub);
    const data = await repository.getDashboardData();

    expect(eventFindMany).toHaveBeenCalledWith({
      where: { status: 'PUBLICADO' },
      select: {
        id: true,
        category: true,
        facultyId: true,
        maxCapacity: true,
        availableCapacity: true,
      },
    });
    expect(registrationFindMany).toHaveBeenCalledWith({
      select: {
        id: true,
        eventId: true,
        status: true,
      },
    });
    expect(facultyFindMany).toHaveBeenCalledWith({
      select: { id: true, name: true },
    });
    expect(data).toEqual({
      publishedEvents,
      registrations,
      faculties,
    });
  });

  it('propaga errores de PrismaClient al fallar cualquiera de sus consultas', async () => {
    const repoEventFail = new PrismaAnalyticsRepository({
      event: { findMany: vi.fn().mockRejectedValue(new Error('DB read timeout')) },
      eventRegistration: { findMany: vi.fn().mockResolvedValue([]) },
      faculty: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient);
    await expect(repoEventFail.getDashboardData()).rejects.toThrow('DB read timeout');

    const repoRegFail = new PrismaAnalyticsRepository({
      event: { findMany: vi.fn().mockResolvedValue([]) },
      eventRegistration: { findMany: vi.fn().mockRejectedValue(new Error('Registrations query error')) },
      faculty: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient);
    await expect(repoRegFail.getDashboardData()).rejects.toThrow('Registrations query error');

    const repoFacFail = new PrismaAnalyticsRepository({
      event: { findMany: vi.fn().mockResolvedValue([]) },
      eventRegistration: { findMany: vi.fn().mockResolvedValue([]) },
      faculty: { findMany: vi.fn().mockRejectedValue(new Error('Faculties query error')) },
    } as unknown as PrismaClient);
    await expect(repoFacFail.getDashboardData()).rejects.toThrow('Faculties query error');
  });

  it('conserva campos opcionales nulos (facultyId, maxCapacity, availableCapacity) y listas vacías', async () => {
    const prismaStub = {
      event: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'evt-null',
            category: 'GENERAL',
            facultyId: null,
            maxCapacity: null,
            availableCapacity: null,
          },
        ]),
      },
      eventRegistration: { findMany: vi.fn().mockResolvedValue([]) },
      faculty: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    const repository = new PrismaAnalyticsRepository(prismaStub);
    await expect(repository.getDashboardData()).resolves.toEqual({
      publishedEvents: [
        {
          id: 'evt-null',
          category: 'GENERAL',
          facultyId: null,
          maxCapacity: null,
          availableCapacity: null,
        },
      ],
      registrations: [],
      faculties: [],
    });
  });

  it('valida dependencias en createAnalyticsModule (DI explícita y fail-fast sin prisma/repositorio)', () => {
    const mockRepo: IAnalyticsRepository = {
      getDashboardData: vi.fn().mockResolvedValue({
        publishedEvents: [],
        registrations: [],
        faculties: [],
      }),
    };

    const appModule = createAnalyticsModule({ analyticsRepository: mockRepo });
    expect(appModule.prefix).toBe('/api/v1/analytics');

    expect(() => createAnalyticsModule({})).toThrow(
      'Analytics module requires either analyticsRepository or prisma.',
    );
  });
});

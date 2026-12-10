import { describe, expect, it, vi } from 'vitest';
import { AnalyticsServiceImpl, type AnalyticsActor, type IAnalyticsRepository } from '../../../src/modules/analytics';
import { ForbiddenException } from '../../../src/shared/errors/app.exception';
import type { UserCapability } from '../../../src/shared/security/identity';

const approverActor: AnalyticsActor = { id: 'approver-1', permissions: ['APROBADOR'] };

describe('AnalyticsServiceImpl (Unit Tests - RF-ANL-01, RF-TEN-01)', () => {
  it('calcula métricas consolidadas con eventos, inscripciones y facultades', async () => {
    const mockRepository: IAnalyticsRepository = {
      getDashboardData: async () => ({
        publishedEvents: [
          {
            id: 'evt-1',
            category: 'ACADEMICO',
            facultyId: 'fac-sistemas',
            maxCapacity: 50,
            availableCapacity: 10,
          },
          {
            id: 'evt-2',
            category: 'CULTURAL',
            facultyId: 'fac-industrial',
            maxCapacity: 100,
            availableCapacity: 50,
          },
          {
            id: 'evt-3',
            category: 'ACADEMICO',
            facultyId: 'fac-sistemas',
            maxCapacity: null,
            availableCapacity: null,
          },
        ],
        registrations: [
          { id: 'reg-1', eventId: 'evt-1', status: 'ASISTIO' },
          { id: 'reg-2', eventId: 'evt-1', status: 'ASISTIO' },
          { id: 'reg-3', eventId: 'evt-1', status: 'CONFIRMADA' },
          { id: 'reg-4', eventId: 'evt-2', status: 'ASISTIO' },
          { id: 'reg-5', eventId: 'evt-3', status: 'CONFIRMADA' },
        ],
        faculties: [
          { id: 'fac-sistemas', name: 'Ingeniería de Sistemas' },
          { id: 'fac-industrial', name: 'Ingeniería Industrial' },
          { id: 'fac-civil', name: 'Ingeniería Civil' },
        ],
      }),
    };

    const service = new AnalyticsServiceImpl(mockRepository);
    const dashboard = await service.getAggregatedDashboard('ECI', approverActor);

    expect(dashboard.tenantId).toBe('ECI');
    expect(dashboard.totalPublishedEvents).toBe(3);
    expect(dashboard.totalRegistrations).toBe(5);
    expect(dashboard.totalAttendeesCheckedIn).toBe(3);
    // 3 / 5 = 60.0%
    expect(dashboard.globalAttendanceRate).toBe(60);

    // evt-1: (50 - 10) / 50 = 80%
    // evt-2: (100 - 50) / 100 = 50%
    // average: (80 + 50) / 2 = 65%
    expect(dashboard.averageCapacityOccupancy).toBe(65);

    // Categories: ACADEMICO: 2, CULTURAL: 1
    const academico = dashboard.eventsByCategory.find((c) => c.category === 'ACADEMICO');
    const cultural = dashboard.eventsByCategory.find((c) => c.category === 'CULTURAL');
    expect(academico?.count).toBe(2);
    expect(cultural?.count).toBe(1);

    // Faculties:
    const facSistemas = dashboard.attendanceByFaculty.find((f) => f.facultyId === 'fac-sistemas');
    const facIndustrial = dashboard.attendanceByFaculty.find((f) => f.facultyId === 'fac-industrial');
    const facCivil = dashboard.attendanceByFaculty.find((f) => f.facultyId === 'fac-civil');

    // evt-1 (3 regs, 2 asistio) + evt-3 (1 reg, 0 asistio) = 4 regs, 2 asistio
    expect(facSistemas?.totalRegistrations).toBe(4);
    expect(facSistemas?.totalCheckedIn).toBe(2);

    // evt-2: 1 reg, 1 asistio
    expect(facIndustrial?.totalRegistrations).toBe(1);
    expect(facIndustrial?.totalCheckedIn).toBe(1);

    // civil: 0 regs, 0 asistio
    expect(facCivil?.totalRegistrations).toBe(0);
    expect(facCivil?.totalCheckedIn).toBe(0);
  });

  it('maneja de forma segura y consistente el estado sin datos (0 eventos, 0 inscripciones)', async () => {
    const emptyRepository: IAnalyticsRepository = {
      getDashboardData: async () => ({
        publishedEvents: [],
        registrations: [],
        faculties: [],
      }),
    };

    const service = new AnalyticsServiceImpl(emptyRepository);
    const dashboard = await service.getAggregatedDashboard('CUSTOM_TENANT', approverActor);

    expect(dashboard.tenantId).toBe('CUSTOM_TENANT');
    expect(dashboard.totalPublishedEvents).toBe(0);
    expect(dashboard.totalRegistrations).toBe(0);
    expect(dashboard.totalAttendeesCheckedIn).toBe(0);
    expect(dashboard.globalAttendanceRate).toBe(0);
    expect(dashboard.averageCapacityOccupancy).toBe(0);
    expect(dashboard.eventsByCategory).toHaveLength(0);
    expect(dashboard.attendanceByFaculty).toHaveLength(0);
  });

  it('propaga errores de persistencia del repositorio', async () => {
    const failingRepository: IAnalyticsRepository = {
      getDashboardData: vi.fn().mockRejectedValue(new Error('Database connection lost')),
    };
    const service = new AnalyticsServiceImpl(failingRepository);

    await expect(service.getAggregatedDashboard('ECI', approverActor)).rejects.toThrow(
      'Database connection lost',
    );
  });

  describe('Defensa en profundidad por capacidades (PR-1.5C)', () => {
    it.each<[string, unknown]>([
      ['actor omitido (undefined)', undefined],
      ['actor null', null],
      ['ID como texto plano (bypass)', 'approver-1'],
      ['actor sin id válido', { id: '   ', permissions: ['APROBADOR'] }],
      ['actor sin arreglo de permisos', { id: 'actor-1' }],
    ])('rechaza ejecución con 403 cuando %s sin consultar el repositorio', async (_label, badActor) => {
      const getDashboardData = vi.fn(async () => ({
        publishedEvents: [],
        registrations: [],
        faculties: [],
      }));
      const mockRepository: IAnalyticsRepository = { getDashboardData };
      const service = new AnalyticsServiceImpl(mockRepository);

      await expect(service.getAggregatedDashboard('ECI', badActor as unknown as AnalyticsActor)).rejects.toThrow(
        ForbiddenException,
      );
      expect(getDashboardData).not.toHaveBeenCalled();
    });

    it.each<[string, UserCapability[], boolean]>([
      ['sin capacidades (DOCENTE/ESTUDIANTE)', [], false],
      ['solo PUBLICADOR', ['PUBLICADOR'], false],
      ['solo APROBADOR', ['APROBADOR'], true],
      ['solo ADMINISTRADOR', ['ADMINISTRADOR'], true],
      ['APROBADOR + ADMINISTRADOR', ['APROBADOR', 'ADMINISTRADOR'], true],
      ['PUBLICADOR + APROBADOR', ['PUBLICADOR', 'APROBADOR'], true],
      ['PUBLICADOR + ADMINISTRADOR', ['PUBLICADOR', 'ADMINISTRADOR'], true],
    ])('%s -> permitido=%s sin consultar repositorio cuando se rechaza', async (_label, permissions, allowed) => {
      const getDashboardData = vi.fn(async () => ({
        publishedEvents: [],
        registrations: [],
        faculties: [],
      }));
      const mockRepository: IAnalyticsRepository = { getDashboardData };
      const service = new AnalyticsServiceImpl(mockRepository);
      const actor = { id: 'actor-1', permissions };

      if (allowed) {
        const res = await service.getAggregatedDashboard('ECI', actor);
        expect(res.tenantId).toBe('ECI');
        expect(getDashboardData).toHaveBeenCalledTimes(1);
      } else {
        await expect(service.getAggregatedDashboard('ECI', actor)).rejects.toThrow(ForbiddenException);
        expect(getDashboardData).not.toHaveBeenCalled();
      }
    });
  });
});

import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '../../../src/shared/errors/app.exception';
import { AnalyticsServiceImpl, type AnalyticsActor } from '../../../src/modules/analytics/services/analytics.service';
import type { UserCapability } from '../../../src/shared/security/identity';

const approverActor: AnalyticsActor = { id: 'approver-1', permissions: ['APROBADOR'] };

interface FakeAnalyticsPrisma {
  event: {
    findMany: () => Promise<
      Array<{
        id: string;
        category: string;
        facultyId: string | null;
        maxCapacity: number | null;
        availableCapacity: number | null;
      }>
    >;
  };
  eventRegistration: {
    findMany: () => Promise<Array<{ id: string; eventId: string; status: string }>>;
  };
  faculty: {
    findMany: () => Promise<Array<{ id: string; name: string }>>;
  };
}

describe('AnalyticsServiceImpl (Unit Tests - RF-ANL-01, RF-TEN-01)', () => {
  it('calcula métricas consolidadas con eventos, inscripciones y facultades', async () => {
    const fakePrisma: FakeAnalyticsPrisma = {
      event: {
        findMany: async () => [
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
      },
      eventRegistration: {
        findMany: async () => [
          { id: 'reg-1', eventId: 'evt-1', status: 'ASISTIO' },
          { id: 'reg-2', eventId: 'evt-1', status: 'ASISTIO' },
          { id: 'reg-3', eventId: 'evt-1', status: 'CONFIRMADA' },
          { id: 'reg-4', eventId: 'evt-2', status: 'ASISTIO' },
          { id: 'reg-5', eventId: 'evt-3', status: 'CONFIRMADA' },
        ],
      },
      faculty: {
        findMany: async () => [
          { id: 'fac-sistemas', name: 'Ingeniería de Sistemas' },
          { id: 'fac-industrial', name: 'Ingeniería Industrial' },
          { id: 'fac-civil', name: 'Ingeniería Civil' },
        ],
      },
    };

    const service = new AnalyticsServiceImpl(fakePrisma as unknown as PrismaClient);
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
    const fakePrisma: FakeAnalyticsPrisma = {
      event: { findMany: async () => [] },
      eventRegistration: { findMany: async () => [] },
      faculty: { findMany: async () => [] },
    };

    const service = new AnalyticsServiceImpl(fakePrisma as unknown as PrismaClient);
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

  describe('Defensa en profundidad por capacidades (PR-1.5C)', () => {
    it.each<[string, unknown]>([
      ['actor omitido (undefined)', undefined],
      ['actor null', null],
      ['ID como texto plano (bypass)', 'approver-1'],
      ['actor sin id válido', { id: '   ', permissions: ['APROBADOR'] }],
      ['actor sin arreglo de permisos', { id: 'actor-1' }],
    ])('rechaza ejecución con 403 cuando %s sin consultar Prisma', async (_label, badActor) => {
      const eventFindMany = vi.fn(async () => []);
      const regFindMany = vi.fn(async () => []);
      const facFindMany = vi.fn(async () => []);
      const fakePrisma: FakeAnalyticsPrisma = {
        event: { findMany: eventFindMany },
        eventRegistration: { findMany: regFindMany },
        faculty: { findMany: facFindMany },
      };
      const service = new AnalyticsServiceImpl(fakePrisma as unknown as PrismaClient);

      await expect(service.getAggregatedDashboard('ECI', badActor as unknown as AnalyticsActor)).rejects.toThrow(
        ForbiddenException,
      );
      expect(eventFindMany).not.toHaveBeenCalled();
      expect(regFindMany).not.toHaveBeenCalled();
      expect(facFindMany).not.toHaveBeenCalled();
    });

    it.each<[string, UserCapability[], boolean]>([
      ['sin capacidades (DOCENTE/ESTUDIANTE)', [], false],
      ['solo PUBLICADOR', ['PUBLICADOR'], false],
      ['solo APROBADOR', ['APROBADOR'], true],
      ['solo ADMINISTRADOR', ['ADMINISTRADOR'], true],
      ['APROBADOR + ADMINISTRADOR', ['APROBADOR', 'ADMINISTRADOR'], true],
      ['PUBLICADOR + APROBADOR', ['PUBLICADOR', 'APROBADOR'], true],
      ['PUBLICADOR + ADMINISTRADOR', ['PUBLICADOR', 'ADMINISTRADOR'], true],
    ])('%s -> permitido=%s sin consultar BD cuando se rechaza', async (_label, permissions, allowed) => {
      const eventFindMany = vi.fn(async () => []);
      const regFindMany = vi.fn(async () => []);
      const facFindMany = vi.fn(async () => []);
      const fakePrisma: FakeAnalyticsPrisma = {
        event: { findMany: eventFindMany },
        eventRegistration: { findMany: regFindMany },
        faculty: { findMany: facFindMany },
      };
      const service = new AnalyticsServiceImpl(fakePrisma as unknown as PrismaClient);
      const actor = { id: 'actor-1', permissions };

      if (allowed) {
        const res = await service.getAggregatedDashboard('ECI', actor);
        expect(res.tenantId).toBe('ECI');
        expect(eventFindMany).toHaveBeenCalledTimes(1);
      } else {
        await expect(service.getAggregatedDashboard('ECI', actor)).rejects.toThrow(ForbiddenException);
        expect(eventFindMany).not.toHaveBeenCalled();
        expect(regFindMany).not.toHaveBeenCalled();
        expect(facFindMany).not.toHaveBeenCalled();
      }
    });
  });
});

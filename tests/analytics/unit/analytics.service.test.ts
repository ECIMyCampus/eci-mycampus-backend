import { describe, expect, it, vi } from 'vitest';
import { AnalyticsServiceImpl, type AnalyticsActor, type IAnalyticsRepository } from '../../../src/modules/analytics';
import { resolveAnalyticsDateRange } from '../../../src/modules/analytics/services/impl/analytics.service.impl';
import { BadRequestException, ForbiddenException } from '../../../src/shared/errors/app.exception';
import type { UserCapability } from '../../../src/shared/security/identity';

const approverActor: AnalyticsActor = { id: 'approver-1', permissions: ['APROBADOR'] };

const emptyAggregates = {
  totalPublishedEvents: 0,
  totalRegistrations: 0,
  totalAttendeesCheckedIn: 0,
  averageCapacityOccupancy: 0,
  eventsByCategory: [],
  attendanceByFaculty: [],
};

describe('AnalyticsServiceImpl (Unit Tests - RF-ANL-01, RF-TEN-01, PR-6.2)', () => {
  it('computes globalAttendanceRate from SQL-aggregated counts without loading individual records', async () => {
    const getDashboardAggregates = vi.fn().mockResolvedValue({
      totalPublishedEvents: 3,
      totalRegistrations: 5,
      totalAttendeesCheckedIn: 3,
      averageCapacityOccupancy: 65,
      eventsByCategory: [
        { category: 'ACADEMICO', count: 2 },
        { category: 'CULTURAL', count: 1 },
      ],
      attendanceByFaculty: [
        { facultyId: 'fac-sistemas', facultyName: 'Ingeniería de Sistemas', totalRegistrations: 4, totalCheckedIn: 2 },
        { facultyId: 'fac-industrial', facultyName: 'Ingeniería Industrial', totalRegistrations: 1, totalCheckedIn: 1 },
        { facultyId: 'fac-civil', facultyName: 'Ingeniería Civil', totalRegistrations: 0, totalCheckedIn: 0 },
      ],
    });
    const mockRepository: IAnalyticsRepository = { getDashboardAggregates };

    const service = new AnalyticsServiceImpl(mockRepository);
    const dashboard = await service.getAggregatedDashboard('ECI', approverActor, {
      from: '2026-01-01',
      to: '2026-12-31',
    });

    expect(getDashboardAggregates).toHaveBeenCalledWith({
      from: new Date('2026-01-01T00:00:00.000-05:00'),
      to: new Date('2026-12-31T23:59:59.999-05:00'),
    });
    expect(dashboard.tenantId).toBe('ECI');
    expect(dashboard.totalPublishedEvents).toBe(3);
    expect(dashboard.totalRegistrations).toBe(5);
    expect(dashboard.totalAttendeesCheckedIn).toBe(3);
    expect(dashboard.globalAttendanceRate).toBe(60);
    expect(dashboard.averageCapacityOccupancy).toBe(65);
    expect(dashboard.eventsByCategory).toHaveLength(2);
    expect(dashboard.attendanceByFaculty).toHaveLength(3);
  });

  it('validates from/to boundaries in America/Bogota and enforces <= 365-day maximum interval', () => {
    expect(resolveAnalyticsDateRange(undefined)).toBeUndefined();

    const fullYear = resolveAnalyticsDateRange({ from: '2026-01-01', to: '2026-12-31' });
    expect(fullYear?.from?.toISOString()).toBe('2026-01-01T05:00:00.000Z');
    expect(fullYear?.to?.toISOString()).toBe('2027-01-01T04:59:59.999Z');

    const onlyFrom = resolveAnalyticsDateRange({ from: '2026-03-01' });
    expect(onlyFrom?.from?.toISOString()).toBe('2026-03-01T05:00:00.000Z');
    expect(onlyFrom!.to!.getTime() - onlyFrom!.from!.getTime()).toBeLessThanOrEqual(365 * 86_400_000);

    const onlyTo = resolveAnalyticsDateRange({ to: '2026-03-01' });
    expect(onlyTo?.to?.toISOString()).toBe('2026-03-02T04:59:59.999Z');
    expect(onlyTo!.to!.getTime() - onlyTo!.from!.getTime()).toBeLessThanOrEqual(365 * 86_400_000);

    expect(() => resolveAnalyticsDateRange({ from: '2026-05-01', to: '2026-04-01' })).toThrow(BadRequestException);
    expect(() => resolveAnalyticsDateRange({ from: '2025-01-01', to: '2026-01-02' })).toThrow(BadRequestException);
    expect(() => resolveAnalyticsDateRange({ from: 'not-a-date' })).toThrow(BadRequestException);
  });

  it('handles empty state safely and propagates repository errors', async () => {
    const emptyService = new AnalyticsServiceImpl({
      getDashboardAggregates: async () => emptyAggregates,
    });
    const dashboard = await emptyService.getAggregatedDashboard('CUSTOM_TENANT', approverActor);
    expect(dashboard).toEqual({
      tenantId: 'CUSTOM_TENANT',
      totalPublishedEvents: 0,
      totalRegistrations: 0,
      totalAttendeesCheckedIn: 0,
      globalAttendanceRate: 0,
      averageCapacityOccupancy: 0,
      eventsByCategory: [],
      attendanceByFaculty: [],
    });

    const failingService = new AnalyticsServiceImpl({
      getDashboardAggregates: vi.fn().mockRejectedValue(new Error('Database connection lost')),
    });
    await expect(failingService.getAggregatedDashboard('ECI', approverActor)).rejects.toThrow(
      'Database connection lost',
    );
  });

  describe('Defense-in-depth capability checks (PR-1.5C)', () => {
    it.each<[string, unknown]>([
      ['actor omitted (undefined)', undefined],
      ['null actor', null],
      ['plain string ID (bypass attempt)', 'approver-1'],
      ['actor without valid id', { id: '   ', permissions: ['APROBADOR'] }],
      ['actor without permissions array', { id: 'actor-1' }],
    ])('rejects execution with 403 when %s without querying the repository', async (_label, badActor) => {
      const getDashboardAggregates = vi.fn(async () => emptyAggregates);
      const service = new AnalyticsServiceImpl({ getDashboardAggregates });

      await expect(service.getAggregatedDashboard('ECI', badActor as unknown as AnalyticsActor)).rejects.toThrow(
        ForbiddenException,
      );
      expect(getDashboardAggregates).not.toHaveBeenCalled();
    });

    it.each<[string, UserCapability[], boolean]>([
      ['no capabilities (DOCENTE/ESTUDIANTE)', [], false],
      ['PUBLICADOR only', ['PUBLICADOR'], false],
      ['APROBADOR only', ['APROBADOR'], true],
      ['ADMINISTRADOR only', ['ADMINISTRADOR'], true],
      ['APROBADOR + ADMINISTRADOR', ['APROBADOR', 'ADMINISTRADOR'], true],
      ['PUBLICADOR + APROBADOR', ['PUBLICADOR', 'APROBADOR'], true],
      ['PUBLICADOR + ADMINISTRADOR', ['PUBLICADOR', 'ADMINISTRADOR'], true],
    ])('%s -> allowed=%s without querying repository on rejection', async (_label, permissions, allowed) => {
      const getDashboardAggregates = vi.fn(async () => emptyAggregates);
      const service = new AnalyticsServiceImpl({ getDashboardAggregates });
      const actor = { id: 'actor-1', permissions };

      if (allowed) {
        const res = await service.getAggregatedDashboard('ECI', actor);
        expect(res.tenantId).toBe('ECI');
        expect(getDashboardAggregates).toHaveBeenCalledTimes(1);
      } else {
        await expect(service.getAggregatedDashboard('ECI', actor)).rejects.toThrow(ForbiddenException);
        expect(getDashboardAggregates).not.toHaveBeenCalled();
      }
    });
  });
});

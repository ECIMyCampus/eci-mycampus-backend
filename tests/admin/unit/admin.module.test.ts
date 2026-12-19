import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  createAdminModules,
  type IAnalyticsRepository,
  type IAuditRepository,
} from '../../../src/modules/admin';

describe('Admin Bounded Context Consolidation (PR-2.5)', () => {
  it('consolidates Analytics (/api/v1/analytics) and Audit (/api/v1/admin/audit-logs) while preserving contracts and DI', () => {
    const analyticsRepository: IAnalyticsRepository = {
      getDashboardAggregates: vi.fn().mockResolvedValue({
        totalPublishedEvents: 0,
        totalRegistrations: 0,
        totalAttendeesCheckedIn: 0,
        averageCapacityOccupancy: 0,
        eventsByCategory: [],
        attendanceByFaculty: [],
      }),
    };
    const auditRepository: IAuditRepository = {
      findPaginated: vi.fn().mockResolvedValue({
        data: [],
        total: 0,
        page: 1,
        limit: 20,
        totalPages: 1,
      }),
    };

    const modules = createAdminModules({ analyticsRepository, auditRepository });
    expect(modules.map((m) => m.prefix)).toEqual(['/api/v1/analytics', '/api/v1/admin/audit-logs']);
  });

  it('supports PrismaClient initialization and fails fast when dependencies are missing', () => {
    const prismaStub = {
      event: { findMany: vi.fn() },
      eventRegistration: { findMany: vi.fn() },
      faculty: { findMany: vi.fn() },
      auditLog: { findMany: vi.fn(), count: vi.fn() },
    } as unknown as PrismaClient;

    const modules = createAdminModules({ prisma: prismaStub });
    expect(modules.map((m) => m.prefix)).toEqual(['/api/v1/analytics', '/api/v1/admin/audit-logs']);

    expect(() => createAdminModules({})).toThrow('Analytics module requires either analyticsRepository or prisma.');
  });
});

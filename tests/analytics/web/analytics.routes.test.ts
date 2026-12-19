import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import {
  analyticsHttpModule,
  AnalyticsServiceImpl,
  type IAnalyticsRepository,
} from '../../../src/modules/analytics';
import type { UserCapability, UserRole } from '../../../src/shared/security/identity';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Analytics API (Capabilities, from/to <= 365d & Anti-PII - MC-ADM-RF-03, PR-1.5C, PR-6.2)', () => {
  let app: FastifyInstance;
  let service: AnalyticsServiceImpl;
  let getDashboardAggregates: ReturnType<typeof vi.fn<IAnalyticsRepository['getDashboardAggregates']>>;

  const tokenFor = (id: string, role: UserRole, permissions?: UserCapability[]) =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@escuelaing.edu.co`,
      fullName: `User ${id}`,
      role,
      ...(permissions !== undefined ? { permissions } : {}),
    })}`;

  beforeEach(async () => {
    getDashboardAggregates = vi.fn(async () => ({
      totalPublishedEvents: 1,
      totalRegistrations: 1,
      totalAttendeesCheckedIn: 1,
      averageCapacityOccupancy: 50,
      eventsByCategory: [{ category: 'ACADEMICO', count: 1 }],
      attendanceByFaculty: [
        {
          facultyId: 'fac-1',
          facultyName: 'Ingeniería de Sistemas',
          totalRegistrations: 1,
          totalCheckedIn: 1,
        },
      ],
    }));

    service = new AnalyticsServiceImpl({ getDashboardAggregates });

    app = await buildApp(config, () => ({
      modules: [analyticsHttpModule({ analyticsService: service })],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  it('rejects unauthenticated requests and invalid Bearer tokens with 401 Unauthorized', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/v1/analytics/dashboard' })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/dashboard',
          headers: { authorization: 'Bearer invalid.jwt.token' },
        })
      ).statusCode,
    ).toBe(401);
  });

  it.each<[string, UserRole, UserCapability[], number]>([
    ['Standard user (ESTUDIANTE without capabilities)', 'ESTUDIANTE', [], 403],
    ['DOCENTE without privileged capabilities', 'DOCENTE', [], 403],
    ['PUBLICADOR without APROBADOR/ADMINISTRADOR', 'DOCENTE', ['PUBLICADOR'], 403],
    ['Legacy role ADMIN without capabilities in permissions[]', 'ADMIN', [], 403],
    ['Legacy role MODERADOR without capabilities in permissions[]', 'MODERADOR', [], 403],
    ['APROBADOR', 'MODERADOR', ['APROBADOR'], 200],
    ['ADMINISTRADOR', 'ADMIN', ['ADMINISTRADOR'], 200],
    ['APROBADOR + ADMINISTRADOR', 'ADMIN', ['APROBADOR', 'ADMINISTRADOR'], 200],
    ['DOCENTE + APROBADOR', 'DOCENTE', ['APROBADOR'], 200],
    ['DOCENTE + ADMINISTRADOR', 'DOCENTE', ['ADMINISTRADOR'], 200],
    ['PUBLICADOR + APROBADOR', 'MODERADOR', ['PUBLICADOR', 'APROBADOR'], 200],
    ['PUBLICADOR + ADMINISTRADOR', 'ADMIN', ['PUBLICADOR', 'ADMINISTRADOR'], 200],
    ['ESTUDIANTE with persisted APROBADOR capability', 'ESTUDIANTE', ['APROBADOR'], 200],
  ])('authorization matrix: %s -> %i', async (_label, role, permissions, expectedStatus) => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/dashboard',
      headers: { authorization: tokenFor('actor-1', role, permissions) },
    });

    expect(res.statusCode).toBe(expectedStatus);
    if (expectedStatus === 200) {
      const body = res.json();
      expect(body).toMatchObject({
        tenantId: 'ECI',
        totalPublishedEvents: 1,
        totalRegistrations: 1,
        totalAttendeesCheckedIn: 1,
        globalAttendanceRate: 100,
      });
      expect(res.body).not.toContain('@escuelaing.edu.co');
      expect(res.body).not.toContain('User actor-1');
    } else {
      expect(res.json()).toMatchObject({ status: 403, code: 'ACCESS_DENIED' });
    }
  });

  it('supports tenantId and America/Bogota from/to query params, rejecting ranges > 365 days or inverted', async () => {
    const adminToken = tokenFor('admin-1', 'ADMIN', ['ADMINISTRADOR']);

    const validRes = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/dashboard?tenantId=CAMPUS_NORTE&from=2026-01-01&to=2026-12-31',
      headers: { authorization: adminToken },
    });
    expect(validRes.statusCode).toBe(200);
    expect(validRes.json().tenantId).toBe('CAMPUS_NORTE');
    expect(getDashboardAggregates).toHaveBeenCalledWith({
      from: new Date('2026-01-01T00:00:00.000-05:00'),
      to: new Date('2026-12-31T23:59:59.999-05:00'),
    });

    const tooWide = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/dashboard?from=2025-01-01&to=2026-01-02',
      headers: { authorization: adminToken },
    });
    expect(tooWide.statusCode).toBe(400);
    expect(tooWide.json().code).toBe('INVALID_DATE_RANGE');

    const inverted = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/dashboard?from=2026-06-01&to=2026-05-01',
      headers: { authorization: adminToken },
    });
    expect(inverted.statusCode).toBe(400);
    expect(inverted.json().code).toBe('INVALID_DATE_RANGE');

    const docs = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(docs.statusCode).toBe(200);
    expect(docs.json().paths['/api/v1/analytics/dashboard'].get.security).toEqual([{ bearerAuth: [] }]);
  });
});

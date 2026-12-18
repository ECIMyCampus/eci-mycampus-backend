import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

describe('Analytics API (Capabilities & Anti-PII - MC-ADM-RF-03, PR-1.5C)', () => {
  let app: FastifyInstance;
  let service: AnalyticsServiceImpl;
  let mockRepository: IAnalyticsRepository;

  const tokenFor = (id: string, role: UserRole, permissions?: UserCapability[]) =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@escuelaing.edu.co`,
      fullName: `User ${id}`,
      role,
      ...(permissions !== undefined ? { permissions } : {}),
    })}`;

  beforeEach(async () => {
    mockRepository = {
      getDashboardData: async () => ({
        publishedEvents: [
          {
            id: 'evt-1',
            category: 'ACADEMICO',
            facultyId: 'fac-1',
            maxCapacity: 50,
            availableCapacity: 25,
          },
        ],
        registrations: [{ id: 'reg-1', eventId: 'evt-1', status: 'ASISTIO' }],
        faculties: [{ id: 'fac-1', name: 'Ingeniería de Sistemas' }],
      }),
    };

    service = new AnalyticsServiceImpl(mockRepository);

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

  it('supports tenantId query param for ADMINISTRADOR and documents bearerAuth in OpenAPI', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/dashboard?tenantId=CAMPUS_NORTE',
      headers: { authorization: tokenFor('admin-1', 'ADMIN', ['ADMINISTRADOR']) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().tenantId).toBe('CAMPUS_NORTE');

    const docs = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(docs.statusCode).toBe(200);
    expect(docs.json().paths['/api/v1/analytics/dashboard'].get.security).toEqual([{ bearerAuth: [] }]);
  });
});

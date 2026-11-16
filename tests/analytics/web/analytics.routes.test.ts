import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { analyticsHttpModule } from '../../../src/modules/analytics/module';
import { AnalyticsServiceImpl } from '../../../src/modules/analytics/services/analytics.service';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Analytics API (Endpoints & RBAC - RF-ANL-01, RF-TEN-01)', () => {
  let app: FastifyInstance;
  let service: AnalyticsServiceImpl;
  let fakePrisma: any;

  const tokenFor = (id: string, role: string) =>
    `Bearer ${app.jwt.sign({ id, email: `${id}@escuelaing.edu.co`, fullName: `User ${id}`, role })}`;

  beforeEach(async () => {
    fakePrisma = {
      event: {
        findMany: async () => [
          {
            id: 'evt-1',
            category: 'ACADEMICO',
            facultyId: 'fac-1',
            maxCapacity: 50,
            availableCapacity: 25,
          },
        ],
      },
      eventRegistration: {
        findMany: async () => [
          { id: 'reg-1', eventId: 'evt-1', status: 'ASISTIO' },
        ],
      },
      faculty: {
        findMany: async () => [{ id: 'fac-1', name: 'Ingeniería de Sistemas' }],
      },
    };

    service = new AnalyticsServiceImpl(fakePrisma);

    app = await buildApp(config, () => ({
      modules: [analyticsHttpModule({ analyticsService: service })],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  it('rechaza petición anónima con 401 Unauthorized', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/dashboard',
    });

    expect(res.statusCode).toBe(401);
  });

  it('rechaza rol ESTUDIANTE con 403 Forbidden', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/dashboard',
      headers: { authorization: tokenFor('student-1', 'ESTUDIANTE') },
    });

    expect(res.statusCode).toBe(403);
  });

  it('permite acceso a rol DOCENTE y retorna métricas de decanatura', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/dashboard',
      headers: { authorization: tokenFor('docente-1', 'DOCENTE') },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tenantId).toBe('ECI');
    expect(body.totalPublishedEvents).toBe(1);
    expect(body.totalRegistrations).toBe(1);
    expect(body.totalAttendeesCheckedIn).toBe(1);
    expect(body.globalAttendanceRate).toBe(100);
    expect(body.eventsByCategory[0].category).toBe('ACADEMICO');
    expect(body.attendanceByFaculty[0].facultyName).toBe('Ingeniería de Sistemas');
  });

  it('permite acceso a rol ADMIN y soporta parametro tenantId', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/dashboard?tenantId=CAMPUS_NORTE',
      headers: { authorization: tokenFor('admin-1', 'ADMIN') },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tenantId).toBe('CAMPUS_NORTE');
  });
});

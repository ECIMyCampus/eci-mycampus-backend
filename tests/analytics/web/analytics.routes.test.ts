import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { analyticsHttpModule } from '../../../src/modules/analytics/module';
import { AnalyticsServiceImpl } from '../../../src/modules/analytics/services/analytics.service';
import type { UserCapability, UserRole } from '../../../src/shared/security/identity';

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
  let fakePrisma: FakeAnalyticsPrisma;

  const tokenFor = (id: string, role: UserRole, permissions?: UserCapability[]) =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@escuelaing.edu.co`,
      fullName: `User ${id}`,
      role,
      ...(permissions !== undefined ? { permissions } : {}),
    })}`;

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
        findMany: async () => [{ id: 'reg-1', eventId: 'evt-1', status: 'ASISTIO' }],
      },
      faculty: {
        findMany: async () => [{ id: 'fac-1', name: 'Ingeniería de Sistemas' }],
      },
    };

    service = new AnalyticsServiceImpl(fakePrisma as unknown as PrismaClient);

    app = await buildApp(config, () => ({
      modules: [analyticsHttpModule({ analyticsService: service })],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  it('rechaza petición anónima y Bearer inválido con 401 Unauthorized', async () => {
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
    ['Usuario estándar (ESTUDIANTE sin capacidades)', 'ESTUDIANTE', [], 403],
    ['DOCENTE sin capacidades privilegiadas', 'DOCENTE', [], 403],
    ['PUBLICADOR sin APROBADOR/ADMINISTRADOR', 'DOCENTE', ['PUBLICADOR'], 403],
    ['Rol heredado ADMIN sin capacidades en permissions[]', 'ADMIN', [], 403],
    ['Rol heredado MODERADOR sin capacidades en permissions[]', 'MODERADOR', [], 403],
    ['APROBADOR', 'MODERADOR', ['APROBADOR'], 200],
    ['ADMINISTRADOR', 'ADMIN', ['ADMINISTRADOR'], 200],
    ['APROBADOR + ADMINISTRADOR', 'ADMIN', ['APROBADOR', 'ADMINISTRADOR'], 200],
    ['DOCENTE + APROBADOR', 'DOCENTE', ['APROBADOR'], 200],
    ['DOCENTE + ADMINISTRADOR', 'DOCENTE', ['ADMINISTRADOR'], 200],
    ['PUBLICADOR + APROBADOR', 'MODERADOR', ['PUBLICADOR', 'APROBADOR'], 200],
    ['PUBLICADOR + ADMINISTRADOR', 'ADMIN', ['PUBLICADOR', 'ADMINISTRADOR'], 200],
    ['ESTUDIANTE con capacidad APROBADOR persistida', 'ESTUDIANTE', ['APROBADOR'], 200],
  ])('matriz de autorización: %s -> %i', async (_label, role, permissions, expectedStatus) => {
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

  it('soporta parámetro tenantId para ADMINISTRADOR y documenta bearerAuth en OpenAPI', async () => {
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

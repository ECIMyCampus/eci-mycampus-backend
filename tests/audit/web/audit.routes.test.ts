import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import { auditHttpModule } from '../../../src/modules/audit/module';
import type { IAuditRepository } from '../../../src/modules/audit/repositories/audit.repository';
import { AuditServiceImpl } from '../../../src/modules/audit/services/impl/audit.service.impl';
import type { AppConfig } from '../../../src/config/env';
import type { UserCapability, UserRole } from '../../../src/shared/security/identity';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

class MockAuditRepository implements IAuditRepository {
  async findPaginated() {
    return {
      items: [
        {
          id: 'log-1',
          actorId: 'admin-1',
          action: 'USER_PERMISSIONS_UPDATED',
          targetEntity: 'User',
          targetId: 'user-1',
          payload: { permissions: ['APROBADOR'] },
          ipAddress: '127.0.0.1',
          createdAt: new Date().toISOString(),
        },
      ],
      total: 1,
      page: 1,
      limit: 20,
      totalPages: 1,
    };
  }
}

describe('Audit API (MC-ADM-RF-04, PR-1.5C)', () => {
  let app: FastifyInstance;

  const tokenFor = (role: UserRole, permissions?: UserCapability[], id = 'actor-1') =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@escuelaing.edu.co`,
      fullName: 'Actor Test',
      role,
      ...(permissions !== undefined ? { permissions } : {}),
    })}`;

  beforeEach(async () => {
    const service = new AuditServiceImpl(new MockAuditRepository());
    app = await buildApp(config, () => ({
      modules: [auditHttpModule({ auditService: service })],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('rechaza peticiones anónimas y Bearer inválido con 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/audit-logs' })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/admin/audit-logs',
          headers: { authorization: 'Bearer bad.token' },
        })
      ).statusCode,
    ).toBe(401);
  });

  it.each<[string, UserRole, UserCapability[], number]>([
    ['Usuario estándar (ESTUDIANTE sin capacidades)', 'ESTUDIANTE', [], 403],
    ['DOCENTE sin capacidades privilegiadas', 'DOCENTE', [], 403],
    ['PUBLICADOR sin ADMINISTRADOR', 'DOCENTE', ['PUBLICADOR'], 403],
    ['APROBADOR sin ADMINISTRADOR', 'MODERADOR', ['APROBADOR'], 403],
    ['PUBLICADOR + APROBADOR sin ADMINISTRADOR', 'MODERADOR', ['PUBLICADOR', 'APROBADOR'], 403],
    ['DOCENTE + APROBADOR sin ADMINISTRADOR', 'DOCENTE', ['APROBADOR'], 403],
    ['Rol heredado ADMIN sin capacidad ADMINISTRADOR en permissions[]', 'ADMIN', [], 403],
    ['ADMINISTRADOR', 'ADMIN', ['ADMINISTRADOR'], 200],
    ['APROBADOR + ADMINISTRADOR', 'ADMIN', ['APROBADOR', 'ADMINISTRADOR'], 200],
    ['DOCENTE + ADMINISTRADOR', 'DOCENTE', ['ADMINISTRADOR'], 200],
    ['PUBLICADOR + ADMINISTRADOR', 'ADMIN', ['PUBLICADOR', 'ADMINISTRADOR'], 200],
    ['ESTUDIANTE con capacidad ADMINISTRADOR persistida', 'ESTUDIANTE', ['ADMINISTRADOR'], 200],
  ])('GET /api/v1/admin/audit-logs para %s -> %i', async (_label, role, permissions, expectedStatus) => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/audit-logs',
      headers: { authorization: tokenFor(role, permissions) },
    });

    expect(res.statusCode).toBe(expectedStatus);
    if (expectedStatus === 200) {
      expect(res.json().items).toHaveLength(1);
      expect(res.json().items[0].action).toBe('USER_PERMISSIONS_UPDATED');
    } else {
      expect(res.json()).toMatchObject({ status: 403, code: 'ACCESS_DENIED' });
    }
  });

  it('documenta seguridad bearerAuth en OpenAPI para GET /api/v1/admin/audit-logs', async () => {
    const docs = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(docs.statusCode).toBe(200);
    expect(docs.json().paths['/api/v1/admin/audit-logs/'].get.security).toEqual([{ bearerAuth: [] }]);
  });
});

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import { auditHttpModule } from '../../../src/modules/audit/module';
import type { IAuditRepository } from '../../../src/modules/audit/repositories/audit.repository';
import { AuditServiceImpl } from '../../../src/modules/audit/services/impl/audit.service.impl';
import type { AppConfig } from '../../../src/config/env';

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
          action: 'ADMIN_ROLE_UPDATED',
          targetEntity: 'User',
          targetId: 'user-1',
          payload: { role: 'MODERADOR' },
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

describe('Audit API (RF-AUD-01, RF-AUD-02)', () => {
  let app: FastifyInstance;

  const tokenFor = (role: string, id = 'admin-1') =>
    `Bearer ${app.jwt.sign({ id, email: `${id}@escuelaing.edu.co`, fullName: 'Admin Test', role })}`;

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

  it('GET /api/v1/admin/audit-logs responde 403 para usuarios sin rol ADMIN', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/audit-logs',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });

    expect(res.statusCode).toBe(403);
  });

  it('GET /api/v1/admin/audit-logs responde 200 con listado paginado para rol ADMIN', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/audit-logs',
      headers: { authorization: tokenFor('ADMIN') },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().items).toHaveLength(1);
    expect(res.json().items[0].action).toBe('ADMIN_ROLE_UPDATED');
  });
});

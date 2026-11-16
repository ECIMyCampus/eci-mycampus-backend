import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { moderationHttpModule } from '../../../src/modules/moderation/module';
import { ModerationServiceImpl } from '../../../src/modules/moderation/services/impl/moderation.service.impl';
import { InMemoryModerationRepository } from '../support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Moderation API (Endpoints & RBAC)', () => {
  let app: FastifyInstance;
  let repository: InMemoryModerationRepository;

  const tokenFor = (role: string, id = 'mod-1') =>
    `Bearer ${app.jwt.sign({ id, email: `${id}@escuelaing.edu.co`, fullName: 'Moderator User', role })}`;

  beforeEach(async () => {
    repository = new InMemoryModerationRepository();
    const service = new ModerationServiceImpl(repository);

    app = await buildApp(config, () => ({
      modules: [moderationHttpModule({ moderationService: service })],
      dispose: async () => {},
    }));

    repository.proposals = [
      {
        id: 'prop-1',
        title: 'Feria de Semilleros',
        description: 'Exposición anual',
        category: 'ACADEMICO',
        organizerId: 'u1',
        organizerName: 'Semilleros',
        buildingId: 'BLQ-A',
        specificLocation: 'Auditorio A',
        startTime: new Date('2026-11-20T10:00:00Z').toISOString(),
        endTime: new Date('2026-11-20T14:00:00Z').toISOString(),
        status: 'PENDIENTE_APROBACION',
        createdAt: new Date().toISOString(),
        urgency: 'NORMAL',
      },
    ];

    repository.reports = [
      {
        id: 'rep-1',
        eventId: 'prop-1',
        reporterUserId: 'u-reporter',
        reason: 'SPAM',
        description: 'Información duplicada',
        status: 'RECIBIDO',
        reviewedBy: null,
        reviewedAt: null,
        resolutionNotes: null,
        createdAt: new Date().toISOString(),
      },
    ];
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('rechaza 401 si se intenta acceder sin autenticación', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/moderation/summary',
    });
    expect(res.statusCode).toBe(401);
  });

  it('rechaza 403 si el rol no es MODERADOR ni ADMIN (e.g. ESTUDIANTE)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/moderation/summary',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(res.statusCode).toBe(403);
  });

  it('permite 200 a MODERADOR para ver el resumen de moderación', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/moderation/summary',
      headers: { authorization: tokenFor('MODERADOR') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      pendingProposalsCount: 1,
      openReportsCount: 1,
    });
  });

  it('GET /proposals lista propuestas pendientes', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/moderation/proposals',
      headers: { authorization: tokenFor('MODERADOR') },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveLength(1);
    expect(body[0].title).toBe('Feria de Semilleros');
  });

  it('POST /proposals/:id/approve aprueba propuesta con éxito', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/moderation/proposals/prop-1/approve',
      headers: { authorization: tokenFor('MODERADOR') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toContain('aprobada exitosamente');
  });

  it('POST /proposals/:id/reject exige motivo de rechazo (RF-APR-02)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/moderation/proposals/prop-1/reject',
      headers: { authorization: tokenFor('MODERADOR') },
      payload: { reason: 'No' }, // < 10 chars
    });
    expect(res.statusCode).toBe(400);
  });

  it('POST /proposals/:id/reject rechaza formalmente con motivo válido', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/moderation/proposals/prop-1/reject',
      headers: { authorization: tokenFor('MODERADOR') },
      payload: { reason: 'El espacio solicitado está reservado para graduaciones institucionales.' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toContain('rechazada formalmente');
  });

  it('GET /reports lista denuncias de eventos', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/moderation/reports',
      headers: { authorization: tokenFor('ADMIN') },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveLength(1);
    expect(body[0].reason).toBe('SPAM');
  });

  it('POST /reports/:id/resolve procesa dictamen de moderación (RF-REP-02)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/moderation/reports/rep-1/resolve',
      headers: { authorization: tokenFor('MODERADOR') },
      payload: {
        action: 'DAR_DE_BAJA_EVENTO',
        resolutionNotes: 'Se comprueba contenido publicitario no institucional no autorizado.',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toContain('Denuncia procesada');
  });
});

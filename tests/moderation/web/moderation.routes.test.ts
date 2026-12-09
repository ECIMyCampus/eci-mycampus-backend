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

  const tokenFor = (role: string, id = 'mod-1', permissions?: string[]) =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@escuelaing.edu.co`,
      fullName: 'Moderator User',
      role,
      ...(permissions !== undefined ? { permissions } : {}),
    })}`;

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

  it('rechaza 401 con JWT inválido en rutas de moderación', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/moderation/proposals',
      headers: { authorization: 'Bearer invalid.jwt.token' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('rechaza 403 en las 8 rutas de moderación para ADMINISTRADOR puro, PUBLICADOR+ADMINISTRADOR, PUBLICADOR, DOCENTE y ESTUDIANTE', async () => {
    const deniedTokens = [
      tokenFor('ADMIN', 'pure-admin-1', ['ADMINISTRADOR']),
      tokenFor('ADMIN', 'pub-admin-1', ['PUBLICADOR', 'ADMINISTRADOR']),
      tokenFor('DOCENTE', 'pub-only-1', ['PUBLICADOR']),
      tokenFor('DOCENTE', 'doc-1', []),
      tokenFor('ESTUDIANTE', 'est-1', []),
    ];

    const calls: Array<{ method: 'GET' | 'POST'; url: string; payload?: Record<string, unknown> }> = [
      { method: 'GET', url: '/api/v1/moderation/summary' },
      { method: 'GET', url: '/api/v1/moderation/proposals' },
      { method: 'GET', url: '/api/v1/moderation/proposals/prop-1' },
      { method: 'POST', url: '/api/v1/moderation/proposals/prop-1/approve' },
      {
        method: 'POST',
        url: '/api/v1/moderation/proposals/prop-1/reject',
        payload: { reason: 'Motivo de rechazo válido por longitud' },
      },
      { method: 'GET', url: '/api/v1/moderation/reports' },
      { method: 'GET', url: '/api/v1/moderation/reports/rep-1' },
      {
        method: 'POST',
        url: '/api/v1/moderation/reports/rep-1/resolve',
        payload: { action: 'DESESTIMAR', resolutionNotes: 'Notas de resolución suficientemente largas' },
      },
    ];

    for (const token of deniedTokens) {
      for (const req of calls) {
        const res = await app.inject({
          ...req,
          headers: { authorization: token },
        });
        expect(res.statusCode).toBe(403);
      }
    }
  });

  it('permite 200 a usuario con capacidad explícita APROBADOR o ADMINISTRADOR+APROBADOR independientemente del rol heredado', async () => {
    const approverToken = tokenFor('DOCENTE', 'doc-approver', ['APROBADOR']);
    const adminApproverToken = tokenFor('ADMIN', 'adm-approver', ['ADMINISTRADOR', 'APROBADOR']);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/moderation/summary',
          headers: { authorization: approverToken },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/moderation/summary',
          headers: { authorization: adminApproverToken },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/moderation/proposals/prop-1',
          headers: { authorization: approverToken },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/moderation/reports/rep-1',
          headers: { authorization: approverToken },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/moderation/proposals/prop-1/approve',
          headers: { authorization: approverToken },
        })
      ).statusCode,
    ).toBe(200);
  });

  it('impide 403 que un APROBADOR apruebe o rechace su propia propuesta', async () => {
    const selfToken = tokenFor('DOCENTE', 'u1', ['APROBADOR']);
    const approveRes = await app.inject({
      method: 'POST',
      url: '/api/v1/moderation/proposals/prop-1/approve',
      headers: { authorization: selfToken },
    });
    expect(approveRes.statusCode).toBe(403);

    const rejectRes = await app.inject({
      method: 'POST',
      url: '/api/v1/moderation/proposals/prop-1/reject',
      headers: { authorization: selfToken },
      payload: { reason: 'Auto rechazo que también debe bloquearse.' },
    });
    expect(rejectRes.statusCode).toBe(403);
    expect(repository.proposals[0].status).toBe('PENDIENTE_APROBACION');
  });

  it('responde 404 para BORRADOR y 409 cuando la propuesta o denuncia ya fue procesada', async () => {
    repository.proposals.push({
      ...repository.proposals[0],
      id: 'prop-draft',
      status: 'BORRADOR',
    });
    repository.proposals.push({
      ...repository.proposals[0],
      id: 'prop-approved',
      status: 'PUBLICADO',
    });
    const approverToken = tokenFor('DOCENTE', 'mod-2', ['APROBADOR']);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/moderation/proposals/prop-draft',
          headers: { authorization: approverToken },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/moderation/proposals/prop-draft/approve',
          headers: { authorization: approverToken },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/moderation/proposals/prop-approved/approve',
          headers: { authorization: approverToken },
        })
      ).statusCode,
    ).toBe(409);

    repository.reports[0].status = 'RESUELTO';
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/moderation/reports/rep-1/resolve',
          headers: { authorization: approverToken },
          payload: { action: 'DESESTIMAR', resolutionNotes: 'Denuncia ya cerrada previamente en sistema.' },
        })
      ).statusCode,
    ).toBe(409);

    for (const nonPendingStatus of ['RECHAZADO', 'CANCELADO', 'ARCHIVADO', 'REUBICACION_LOGISTICA_PENDIENTE'] as const) {
      const id = `prop-${nonPendingStatus.toLowerCase()}`;
      repository.proposals.push({
        ...repository.proposals[0],
        id,
        status: nonPendingStatus,
      });
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/moderation/proposals/${id}/approve`,
            headers: { authorization: approverToken },
          })
        ).statusCode,
      ).toBe(409);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/moderation/proposals/${id}/reject`,
            headers: { authorization: approverToken },
            payload: { reason: 'Motivo de rechazo sobre estado terminal inválido.' },
          })
        ).statusCode,
      ).toBe(409);
    }
  });

  it('responde 200 al primero y 409 Conflict al segundo ante solicitudes HTTP concurrentes de moderación', async () => {
    const originalFind = repository.findProposalById.bind(repository);
    let reads = 0;
    let releaseReads!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    repository.findProposalById = async (id: string) => {
      const found = await originalFind(id);
      reads += 1;
      if (reads === 2) {
        releaseReads();
      }
      await bothRead;
      return found ? { ...found } : null;
    };

    const approverOne = tokenFor('DOCENTE', 'mod-1', ['APROBADOR']);
    const approverTwo = tokenFor('ADMIN', 'mod-2', ['ADMINISTRADOR', 'APROBADOR']);
    const [resOne, resTwo] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/moderation/proposals/prop-1/approve',
        headers: { authorization: approverOne },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/moderation/proposals/prop-1/reject',
        headers: { authorization: approverTwo },
        payload: { reason: 'Rechazo concurrente por HTTP que no debe sobrescribir.' },
      }),
    ]);

    expect([resOne.statusCode, resTwo.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);
    expect(['PUBLICADO', 'RECHAZADO']).toContain(repository.proposals[0].status);
    expect(repository.audits).toHaveLength(1);
  });

  it('responde [200, 409] ante aprobación simultánea, rechazo simultáneo y resolución concurrente de denuncia en HTTP', async () => {
    repository.proposals.push({
      ...repository.proposals[0],
      id: 'prop-concurrent-approve',
      status: 'PENDIENTE_APROBACION',
    });
    repository.proposals.push({
      ...repository.proposals[0],
      id: 'prop-concurrent-reject',
      status: 'PENDIENTE_APROBACION',
    });

    const originalFindProposal = repository.findProposalById.bind(repository);
    const gateCounts = new Map<string, number>();
    const gateResolvers = new Map<string, () => void>();
    const gatePromises = new Map<string, Promise<void>>();
    for (const id of ['prop-concurrent-approve', 'prop-concurrent-reject']) {
      gatePromises.set(
        id,
        new Promise<void>((resolve) => {
          gateResolvers.set(id, resolve);
        }),
      );
    }

    repository.findProposalById = async (id: string) => {
      const found = await originalFindProposal(id);
      if (gatePromises.has(id)) {
        const count = (gateCounts.get(id) ?? 0) + 1;
        gateCounts.set(id, count);
        if (count === 2) gateResolvers.get(id)?.();
        await gatePromises.get(id);
      }
      return found ? { ...found } : null;
    };

    const originalFindReport = repository.findReportById.bind(repository);
    let repReads = 0;
    let releaseRep!: () => void;
    const bothReportsRead = new Promise<void>((resolve) => {
      releaseRep = resolve;
    });
    repository.findReportById = async (id: string) => {
      const found = await originalFindReport(id);
      repReads += 1;
      if (repReads === 2) releaseRep();
      await bothReportsRead;
      return found ? { ...found } : null;
    };

    const m1 = tokenFor('DOCENTE', 'mod-1', ['APROBADOR']);
    const m2 = tokenFor('ADMIN', 'mod-2', ['ADMINISTRADOR', 'APROBADOR']);

    const [appA, appB] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/v1/moderation/proposals/prop-concurrent-approve/approve', headers: { authorization: m1 } }),
      app.inject({ method: 'POST', url: '/api/v1/moderation/proposals/prop-concurrent-approve/approve', headers: { authorization: m2 } }),
    ]);
    expect([appA.statusCode, appB.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);

    const [rejA, rejB] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/moderation/proposals/prop-concurrent-reject/reject',
        headers: { authorization: m1 },
        payload: { reason: 'Motivo de rechazo simultáneo A válido' },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/moderation/proposals/prop-concurrent-reject/reject',
        headers: { authorization: m2 },
        payload: { reason: 'Motivo de rechazo simultáneo B válido' },
      }),
    ]);
    expect([rejA.statusCode, rejB.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);

    const [repA, repB] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/moderation/reports/rep-1/resolve',
        headers: { authorization: m1 },
        payload: { action: 'DESESTIMAR', resolutionNotes: 'Desestimación HTTP concurrente.' },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/moderation/reports/rep-1/resolve',
        headers: { authorization: m2 },
        payload: { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: 'Baja HTTP concurrente tras desestimación.' },
      }),
    ]);
    expect([repA.statusCode, repB.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);
  });
});

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITransactionalOutboxWriter } from '../../../src/shared/application/outbox';
import { createPrismaUnitOfWork } from '../../../src/shared/persistence/prisma-transaction';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { adminModerationHttpModule, moderationHttpModule } from '../../../src/modules/moderation/module';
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
    const routeUow = createPrismaUnitOfWork({ $transaction: async (fn) => fn({}) });
    const routeOutboxWriter: ITransactionalOutboxWriter = {
      enqueue: vi.fn().mockResolvedValue(undefined),
      enqueueBatch: vi.fn().mockResolvedValue(undefined),
      cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
    };
    const service = new ModerationServiceImpl(repository, undefined, undefined, routeUow, routeOutboxWriter);

    app = await buildApp(config, () => ({
      modules: [
        moderationHttpModule({ moderationService: service }),
        adminModerationHttpModule({ moderationService: service }),
      ],
      dispose: async () => {},
    }));

    const defaultStart = new Date(Date.now() + 7 * 86_400_000);
    const defaultEnd = new Date(defaultStart.getTime() + 4 * 3_600_000);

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
        startTime: defaultStart.toISOString(),
        endTime: defaultEnd.toISOString(),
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

  it('rejects with 401 when attempting access without authentication', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/moderation/summary',
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects with 403 if role is neither MODERADOR nor ADMIN (e.g., ESTUDIANTE)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/moderation/summary',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(res.statusCode).toBe(403);
  });

  it('allows 200 for MODERADOR to view moderation summary', async () => {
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

  it('GET /proposals lists pending proposals', async () => {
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

  it('POST /proposals/:id/approve approves proposal successfully', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/moderation/proposals/prop-1/approve',
      headers: { authorization: tokenFor('MODERADOR') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toContain('aprobada exitosamente');
  });

  it('POST /proposals/:id/reject requires rejection reason (RF-APR-02)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/moderation/proposals/prop-1/reject',
      headers: { authorization: tokenFor('MODERADOR') },
      payload: { reason: 'No' }, // < 10 chars
    });
    expect(res.statusCode).toBe(400);
  });

  it('POST /proposals/:id/reject formally rejects with valid reason', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/moderation/proposals/prop-1/reject',
      headers: { authorization: tokenFor('MODERADOR') },
      payload: { reason: 'El espacio solicitado está reservado para graduaciones institucionales.' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toContain('rechazada formalmente');
  });

  it('GET /reports lists event reports', async () => {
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

  it('POST /reports/:id/resolve processes moderation decision (RF-REP-02)', async () => {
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

  it('rejects with 401 on moderation routes with invalid JWT', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/moderation/proposals',
      headers: { authorization: 'Bearer invalid.jwt.token' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects with 403 on all 8 moderation routes for pure ADMINISTRADOR, PUBLICADOR+ADMINISTRADOR, PUBLICADOR, DOCENTE, and ESTUDIANTE', async () => {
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

  it('allows 200 for user with explicit APROBADOR or ADMINISTRADOR+APROBADOR capability regardless of legacy role', async () => {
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

  it('blocks with 403 an APROBADOR from approving or rejecting their own proposal', async () => {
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

  it('responds 404 for BORRADOR and 409 when proposal or report was already processed', async () => {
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

    for (const nonPendingStatus of ['RECHAZADO', 'CANCELADO', 'ARCHIVADO', 'PUBLICADO'] as const) {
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

  it('responds 200 to first and 409 Conflict to second under concurrent moderation HTTP requests', async () => {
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

  it('responds [200, 409] on simultaneous approval, simultaneous rejection, and concurrent report resolution over HTTP', async () => {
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

  it('PR-2.2 HTTP: blocks approval <= now (400), filters/paginates urgency, enforces note 10..500 on DAR_DE_BAJA_EVENTO, and omits reporterUserId', async () => {
    const fixedNow = new Date('2026-12-10T12:00:00.000Z');
    const timedService = new ModerationServiceImpl(
      repository,
      undefined,
      () => fixedNow,
      createPrismaUnitOfWork({ $transaction: async (fn) => fn({}) }),
      {
        enqueue: vi.fn().mockResolvedValue(undefined),
        enqueueBatch: vi.fn().mockResolvedValue(undefined),
        cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
      },
    );
    const timedApp = await buildApp(config, () => ({
      modules: [moderationHttpModule({ moderationService: timedService })],
      dispose: async () => {},
    }));

    const tok = (role: string, id: string, permissions: string[]) =>
      `Bearer ${timedApp.jwt.sign({ id, email: `${id}@escuelaing.edu.co`, fullName: id, role, permissions })}`;

    try {
      const approverToken = tok('DOCENTE', 'mod-pr22', ['APROBADOR']);
      const boundary = fixedNow.getTime() + 48 * 3_600_000;

      repository.proposals = [
        {
          id: 'p-now',
          title: 'Justo Ahora',
          description: 'D',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Org',
          buildingId: 'BLQ-A',
          specificLocation: 'A-101',
          startTime: fixedNow.toISOString(),
          endTime: new Date(fixedNow.getTime() + 3_600_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'ALTA',
        },
        {
          id: 'p-past',
          title: 'Pasado',
          description: 'D',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Org',
          buildingId: 'BLQ-A',
          specificLocation: 'A-102',
          startTime: new Date(fixedNow.getTime() - 60_000).toISOString(),
          endTime: new Date(fixedNow.getTime() + 3_600_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'ALTA',
        },
        {
          id: 'p-alta-1',
          title: 'Alta 1h',
          description: 'D',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Org',
          buildingId: 'BLQ-A',
          specificLocation: 'A-103',
          startTime: new Date(fixedNow.getTime() + 3_600_000).toISOString(),
          endTime: new Date(fixedNow.getTime() + 7_200_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'ALTA',
        },
        {
          id: 'p-alta-edge',
          title: 'Alta Exacto 48h',
          description: 'D',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Org',
          buildingId: 'BLQ-A',
          specificLocation: 'A-104',
          startTime: new Date(boundary).toISOString(),
          endTime: new Date(boundary + 3_600_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'ALTA',
        },
        {
          id: 'p-normal-edge',
          title: 'Normal 48h+1ms',
          description: 'D',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Org',
          buildingId: 'BLQ-A',
          specificLocation: 'A-105',
          startTime: new Date(boundary + 1).toISOString(),
          endTime: new Date(boundary + 3_600_001).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'NORMAL',
        },
      ];

      // T2.2.2: startTime === now y < now devuelven 400
      expect(
        (
          await timedApp.inject({
            method: 'POST',
            url: '/api/v1/moderation/proposals/p-now/approve',
            headers: { authorization: approverToken },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await timedApp.inject({
            method: 'POST',
            url: '/api/v1/moderation/proposals/p-past/approve',
            headers: { authorization: approverToken },
          })
        ).statusCode,
      ).toBe(400);

      // T2.2.2: future startTime does approve 200
      expect(
        (
          await timedApp.inject({
            method: 'POST',
            url: '/api/v1/moderation/proposals/p-alta-1/approve',
            headers: { authorization: approverToken },
          })
        ).statusCode,
      ).toBe(200);

      // T2.2.3: ALTA and NORMAL paginated with consistent X-Total-Count
      const altaPage = await timedApp.inject({
        method: 'GET',
        url: '/api/v1/moderation/proposals?urgency=ALTA&page=2&limit=2',
        headers: { authorization: approverToken },
      });
      expect(altaPage.statusCode).toBe(200);
      expect(altaPage.headers['x-total-count']).toBe('3');
      expect(altaPage.json().map((p: { id: string; urgency: string }) => ({ id: p.id, urgency: p.urgency }))).toEqual([
        { id: 'p-alta-edge', urgency: 'ALTA' },
      ]);

      const detailAltaEdge = await timedApp.inject({
        method: 'GET',
        url: '/api/v1/moderation/proposals/p-alta-edge',
        headers: { authorization: approverToken },
      });
      expect(detailAltaEdge.statusCode).toBe(200);
      expect(detailAltaEdge.json().urgency).toBe('ALTA');

      const normalPage = await timedApp.inject({
        method: 'GET',
        url: '/api/v1/moderation/proposals?urgency=NORMAL&page=1&limit=10',
        headers: { authorization: approverToken },
      });
      expect(normalPage.statusCode).toBe(200);
      expect(normalPage.headers['x-total-count']).toBe('1');
      expect(normalPage.json().map((p: { id: string; urgency: string }) => ({ id: p.id, urgency: p.urgency }))).toEqual([
        { id: 'p-normal-edge', urgency: 'NORMAL' },
      ]);

      const detailNormalEdge = await timedApp.inject({
        method: 'GET',
        url: '/api/v1/moderation/proposals/p-normal-edge',
        headers: { authorization: approverToken },
      });
      expect(detailNormalEdge.statusCode).toBe(200);
      expect(detailNormalEdge.json().urgency).toBe('NORMAL');

      // T2.2.4: note 9, whitespace, 501 rejected with 400; 10 and 500 accepted with 200; DESESTIMAR >500 accepted
      for (const badNote of ['         ', '123456789', 'z'.repeat(501)]) {
        expect(
          (
            await timedApp.inject({
              method: 'POST',
              url: '/api/v1/moderation/reports/rep-1/resolve',
              headers: { authorization: approverToken },
              payload: { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: badNote },
            })
          ).statusCode,
        ).toBe(400);
      }

      expect(
        (
          await timedApp.inject({
            method: 'POST',
            url: '/api/v1/moderation/reports/rep-1/resolve',
            headers: { authorization: approverToken },
            payload: { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: '1234567890' },
          })
        ).statusCode,
      ).toBe(200);

      repository.reports.push({
        id: 'rep-500',
        eventId: 'p-normal-edge',
        reporterUserId: 'secret-u500',
        reason: 'SPAM',
        description: 'Detalle',
        status: 'RECIBIDO',
        reviewedBy: null,
        reviewedAt: null,
        resolutionNotes: null,
        createdAt: fixedNow.toISOString(),
      });
      expect(
        (
          await timedApp.inject({
            method: 'POST',
            url: '/api/v1/moderation/reports/rep-500/resolve',
            headers: { authorization: approverToken },
            payload: { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: 'n'.repeat(500) },
          })
        ).statusCode,
      ).toBe(200);

      repository.reports.push({
        id: 'rep-des-600',
        eventId: 'p-alta-edge',
        reporterUserId: 'secret-udes',
        reason: 'OTRO',
        description: 'Detalle',
        status: 'RECIBIDO',
        reviewedBy: null,
        reviewedAt: null,
        resolutionNotes: null,
        createdAt: fixedNow.toISOString(),
      });
      expect(
        (
          await timedApp.inject({
            method: 'POST',
            url: '/api/v1/moderation/reports/rep-des-600/resolve',
            headers: { authorization: approverToken },
            payload: { action: 'DESESTIMAR', resolutionNotes: 'm'.repeat(600) },
          })
        ).statusCode,
      ).toBe(200);

      // T2.2.5: list and detail never expose reporterUserId
      const listRes = await timedApp.inject({
        method: 'GET',
        url: '/api/v1/moderation/reports',
        headers: { authorization: approverToken },
      });
      expect(listRes.statusCode).toBe(200);
      for (const item of listRes.json() as Array<Record<string, unknown>>) {
        expect('reporterUserId' in item).toBe(false);
      }

      const detailRes = await timedApp.inject({
        method: 'GET',
        url: '/api/v1/moderation/reports/rep-500',
        headers: { authorization: approverToken },
      });
      expect(detailRes.statusCode).toBe(200);
      expect('reporterUserId' in detailRes.json()).toBe(false);
    } finally {
      await timedApp.close();
    }
  });

  describe('PR-4.1 PATCH /api/v1/admin/moderation/events/:id/featured (MC-RAD-RF-02, MC-RN-085)', () => {
    const EVT_UUID = '11111111-1111-4111-8111-111111111111';
    const DRAFT_UUID = '22222222-2222-4222-8222-222222222222';
    const CANCELLED_UUID = '33333333-3333-4333-8333-333333333333';

    it('requires 401 without token and 403 without APROBADOR capability (incl. pure ADMINISTRADOR and anti self-curation)', async () => {
      repository.proposals.push({
        id: EVT_UUID,
        title: 'Simposio Ingeniería',
        description: 'Evento publicado',
        category: 'ACADEMICO',
        organizerId: 'org-owner',
        organizerName: 'Organizador',
        buildingId: 'BLQ-A',
        specificLocation: 'Auditorio',
        startTime: new Date(Date.now() + 86_400_000).toISOString(),
        endTime: new Date(Date.now() + 90_000_000).toISOString(),
        status: 'PUBLICADO',
        createdAt: new Date().toISOString(),
        urgency: 'NORMAL',
      });

      const unauth = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/moderation/events/${EVT_UUID}/featured`,
        payload: { featured: true },
      });
      expect(unauth.statusCode).toBe(401);

      for (const unauthorized of [
        tokenFor('ESTUDIANTE', 'est-1', []),
        tokenFor('DOCENTE', 'doc-1', ['PUBLICADOR']),
        tokenFor('ADMIN', 'adm-1', ['ADMINISTRADOR']),
      ]) {
        const forbidden = await app.inject({
          method: 'PATCH',
          url: `/api/v1/admin/moderation/events/${EVT_UUID}/featured`,
          headers: { authorization: unauthorized },
          payload: { featured: true },
        });
        expect(forbidden.statusCode).toBe(403);
      }

      // Anti self-curation (MC-RN-085): organizer themselves receives 403 even with APROBADOR
      const selfCuration = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/moderation/events/${EVT_UUID}/featured`,
        headers: { authorization: tokenFor('DOCENTE', 'org-owner', ['APROBADOR']) },
        payload: { featured: true },
      });
      expect(selfCuration.statusCode).toBe(403);
      expect(selfCuration.json()).toMatchObject({
        status: 403,
        error: 'Forbidden',
        mensaje: 'No puedes destacar un evento organizado por ti mismo.',
      });
    });

    it('validates UUID and body (400), missing event (404), non-published statuses (409), and audits toggle on 200', async () => {
      repository.proposals.push(
        {
          id: EVT_UUID,
          title: 'Feria Ciencia ECI',
          description: 'Publicado',
          category: 'ACADEMICO',
          organizerId: 'org-owner',
          organizerName: 'Organizador',
          buildingId: 'BLQ-A',
          specificLocation: 'Plazoleta',
          startTime: new Date(Date.now() + 86_400_000).toISOString(),
          endTime: new Date(Date.now() + 90_000_000).toISOString(),
          status: 'PUBLICADO',
          createdAt: new Date().toISOString(),
          urgency: 'NORMAL',
        },
        {
          id: DRAFT_UUID,
          title: 'Borrador',
          description: 'No publicado',
          category: 'ACADEMICO',
          organizerId: 'org-owner',
          organizerName: 'Organizador',
          buildingId: 'BLQ-A',
          specificLocation: 'Salón 101',
          startTime: new Date(Date.now() + 86_400_000).toISOString(),
          endTime: new Date(Date.now() + 90_000_000).toISOString(),
          status: 'BORRADOR',
          createdAt: new Date().toISOString(),
          urgency: 'NORMAL',
        },
        {
          id: CANCELLED_UUID,
          title: 'Cancelado',
          description: 'Cancelado',
          category: 'ACADEMICO',
          organizerId: 'org-owner',
          organizerName: 'Organizador',
          buildingId: 'BLQ-A',
          specificLocation: 'Salón 102',
          startTime: new Date(Date.now() + 86_400_000).toISOString(),
          endTime: new Date(Date.now() + 90_000_000).toISOString(),
          status: 'CANCELADO',
          createdAt: new Date().toISOString(),
          urgency: 'NORMAL',
        },
      );

      const approverHeader = { authorization: tokenFor('DOCENTE', 'approver-2', ['APROBADOR']) };

      // 400: invalid UUID and malformed payloads
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: '/api/v1/admin/moderation/events/not-a-uuid/featured',
            headers: approverHeader,
            payload: { featured: true },
          })
        ).statusCode,
      ).toBe(400);

      for (const badBody of [{}, { featured: 'true' }, { featured: true, extra: 1 }]) {
        expect(
          (
            await app.inject({
              method: 'PATCH',
              url: `/api/v1/admin/moderation/events/${EVT_UUID}/featured`,
              headers: approverHeader,
              payload: badBody,
            })
          ).statusCode,
        ).toBe(400);
      }

      // 404: missing event
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: '/api/v1/admin/moderation/events/99999999-9999-4999-8999-999999999999/featured',
            headers: approverHeader,
            payload: { featured: true },
          })
        ).statusCode,
      ).toBe(404);

      // 409: BORRADOR and CANCELADO cannot be featured
      for (const nonPublishedId of [DRAFT_UUID, CANCELLED_UUID]) {
        expect(
          (
            await app.inject({
              method: 'PATCH',
              url: `/api/v1/admin/moderation/events/${nonPublishedId}/featured`,
              headers: approverHeader,
              payload: { featured: true },
            })
          ).statusCode,
        ).toBe(409);
      }

      // 200: feature true and then false + EVENT_FEATURED_CHANGED audit log
      const featureRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/moderation/events/${EVT_UUID}/featured`,
        headers: approverHeader,
        payload: { featured: true },
      });
      expect(featureRes.statusCode).toBe(200);
      expect(featureRes.json()).toMatchObject({
        id: EVT_UUID,
        isFeatured: true,
        featured: true,
        status: 'PUBLICADO',
      });
      expect(repository.featuredEvents.get(EVT_UUID)).toBe(true);

      const unfeatureRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/moderation/events/${EVT_UUID}/featured`,
        headers: approverHeader,
        payload: { featured: false },
      });
      expect(unfeatureRes.statusCode).toBe(200);
      expect(unfeatureRes.json()).toMatchObject({
        id: EVT_UUID,
        isFeatured: false,
        featured: false,
      });
      expect(repository.featuredEvents.get(EVT_UUID)).toBe(false);
      expect(repository.audits.map((a) => a.action)).toEqual([
        'EVENT_FEATURED_CHANGED',
        'EVENT_FEATURED_CHANGED',
      ]);
    });
  });
});

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { checkinHttpModule } from '../../../src/modules/checkin/module';
import { CheckinServiceImpl } from '../../../src/modules/checkin/services/checkin.service';
import type { UserCapability } from '../../../src/shared/security/identity';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Check-in QR API (Endpoints, anti-IDOR y capacidades)', () => {
  let app: FastifyInstance;
  let service: CheckinServiceImpl;
  let fakePrisma: any;
  let currentTime: Date;
  let state: {
    regStatus: string;
    eventStatus: string;
    startTime: Date;
    endTime: Date;
  };
  let auditLogs: Array<Record<string, unknown>>;

  const REG_ID = '11111111-1111-4111-8111-111111111111';
  const EVENT_ID = '22222222-2222-4222-8222-222222222222';
  const USER_ID = 'u-student';
  const ORG_ID = 'u-organizer';

  const tokenFor = (id: string, role: string, permissions: UserCapability[] = []) =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@escuelaing.edu.co`,
      fullName: `User ${id}`,
      role,
      permissions,
    })}`;

  beforeEach(async () => {
    currentTime = new Date('2026-12-10T15:00:00.000Z');
    state = {
      regStatus: 'CONFIRMADA',
      eventStatus: 'PUBLICADO',
      startTime: new Date('2026-12-10T15:00:00.000Z'),
      endTime: new Date('2026-12-10T17:00:00.000Z'),
    };
    auditLogs = [];

    fakePrisma = {
      eventRegistration: {
        findUnique: async ({ where }: any) =>
          where.id === REG_ID
            ? {
                id: REG_ID,
                eventId: EVENT_ID,
                userId: USER_ID,
                status: state.regStatus,
                event: {
                  id: EVENT_ID,
                  title: 'Taller Kubernetes',
                  organizerId: ORG_ID,
                  status: state.eventStatus,
                  startTime: state.startTime,
                  endTime: state.endTime,
                },
              }
            : null,
        updateMany: async ({ where, data }: any) => {
          if (where.id === REG_ID && state.regStatus === where.status) {
            state.regStatus = data.status;
            return { count: 1 };
          }
          return { count: 0 };
        },
      },
      auditLog: {
        create: async ({ data }: any) => {
          auditLogs.push(data);
          return { id: `audit-${auditLogs.length}`, ...data };
        },
      },
      userProfile: {
        findUnique: async () => ({ fullName: 'Diana Prince' }),
      },
      $transaction: async (callback: (tx: any) => Promise<unknown>) => callback(fakePrisma),
    };

    service = new CheckinServiceImpl(fakePrisma, 'secret-key-123456', () => currentTime);

    app = await buildApp(config, () => ({
      modules: [checkinHttpModule({ checkinService: service })],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('GET /credential/:id retorna 200 al titular, 401 anónimo y 404 anti-IDOR a terceros o administradores', async () => {
    expect((await app.inject({ method: 'GET', url: `/api/v1/checkin/credential/${REG_ID}` })).statusCode).toBe(401);

    const thirdParty = await app.inject({
      method: 'GET',
      url: `/api/v1/checkin/credential/${REG_ID}`,
      headers: { authorization: tokenFor('other-user', 'ESTUDIANTE', []) },
    });
    expect(thirdParty.statusCode).toBe(404);

    const adminNonOwner = await app.inject({
      method: 'GET',
      url: `/api/v1/checkin/credential/${REG_ID}`,
      headers: { authorization: tokenFor('admin-user', 'ADMIN', ['ADMINISTRADOR', 'APROBADOR']) },
    });
    expect(adminNonOwner.statusCode).toBe(404);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/checkin/credential/${REG_ID}`,
      headers: { authorization: tokenFor(USER_ID, 'ESTUDIANTE', []) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.token).toBeDefined();
    expect(body.qrPayload).toContain('ECI-QR:');
  });

  it('GET /credential/:id retorna 409 si la inscripción o el evento fueron cancelados', async () => {
    state.regStatus = 'CANCELADA';
    const cancelledReg = await app.inject({
      method: 'GET',
      url: `/api/v1/checkin/credential/${REG_ID}`,
      headers: { authorization: tokenFor(USER_ID, 'ESTUDIANTE', []) },
    });
    expect(cancelledReg.statusCode).toBe(409);

    state.regStatus = 'CONFIRMADA';
    state.eventStatus = 'CANCELADO';
    const cancelledEvent = await app.inject({
      method: 'GET',
      url: `/api/v1/checkin/credential/${REG_ID}`,
      headers: { authorization: tokenFor(USER_ID, 'ESTUDIANTE', []) },
    });
    expect(cancelledEvent.statusCode).toBe(409);
  });

  it('POST /scan permite al organizador y a APROBADOR, pero bloquea 403 a ADMINISTRADOR puro y no autorizados', async () => {
    const cred = await service.generateCredential(REG_ID, USER_ID);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/checkin/scan',
          payload: { token: cred.token },
        })
      ).statusCode,
    ).toBe(401);

    const pureAdmin = await app.inject({
      method: 'POST',
      url: '/api/v1/checkin/scan',
      headers: { authorization: tokenFor('admin-only', 'ADMIN', ['ADMINISTRADOR']) },
      payload: { token: cred.token },
    });
    expect(pureAdmin.statusCode).toBe(403);

    const otherPublisher = await app.inject({
      method: 'POST',
      url: '/api/v1/checkin/scan',
      headers: { authorization: tokenFor('pub-other', 'DOCENTE', ['PUBLICADOR']) },
      payload: { token: cred.token },
    });
    expect(otherPublisher.statusCode).toBe(403);

    const organizerRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkin/scan',
      headers: { authorization: tokenFor(ORG_ID, 'DOCENTE', ['PUBLICADOR']) },
      payload: { token: cred.token },
    });
    expect(organizerRes.statusCode).toBe(200);
    expect(organizerRes.json().status).toBe('ASISTIO');
    expect(organizerRes.json().attendeeName).toBe('Diana Prince');

    // Segundo escaneo sobre la misma credencial por un APROBADOR -> 409 conflicto
    const duplicateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkin/scan',
      headers: { authorization: tokenFor('approver-user', 'MODERADOR', ['APROBADOR']) },
      payload: { token: cred.token },
    });
    expect(duplicateRes.statusCode).toBe(409);

    // Nuevo registro validado por APROBADOR -> 200
    state.regStatus = 'CONFIRMADA';
    const approverRes = await app.inject({
      method: 'POST',
      url: '/api/v1/checkin/scan',
      headers: { authorization: tokenFor('approver-user', 'MODERADOR', ['APROBADOR']) },
      payload: { token: cred.token },
    });
    expect(approverRes.statusCode).toBe(200);
    expect(auditLogs).toHaveLength(2);
  });

  it('POST /scan valida ventana de asistencia [-1 h, +4 h] con 409 anticipado y 422 expirado', async () => {
    const cred = await service.generateCredential(REG_ID, USER_ID);

    currentTime = new Date(state.startTime.getTime() - 61 * 60 * 1000);
    const tooEarly = await app.inject({
      method: 'POST',
      url: '/api/v1/checkin/scan',
      headers: { authorization: tokenFor(ORG_ID, 'DOCENTE', ['PUBLICADOR']) },
      payload: { token: cred.token },
    });
    expect(tooEarly.statusCode).toBe(409);

    currentTime = new Date(state.endTime.getTime() + 4 * 60 * 60 * 1000 + 60 * 1000);
    const expired = await app.inject({
      method: 'POST',
      url: '/api/v1/checkin/scan',
      headers: { authorization: tokenFor(ORG_ID, 'DOCENTE', ['PUBLICADOR']) },
      payload: { token: cred.token },
    });
    expect(expired.statusCode).toBe(422);
  });
});

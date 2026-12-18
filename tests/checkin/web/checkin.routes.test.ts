import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import {
  checkinHttpModule,
  CheckinServiceImpl,
  type ICheckinRepository,
} from '../../../src/modules/checkin';
import type { UserCapability } from '../../../src/shared/security/identity';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

interface MockAuditCreateInput {
  actorId: string;
  action: string;
  targetEntity: string;
  targetId: string;
  payload: Record<string, unknown>;
  ipAddress: string;
}

describe('Check-in QR API (Endpoints, anti-IDOR, and capabilities)', () => {
  let app: FastifyInstance;
  let service: CheckinServiceImpl;
  let mockRepository: ICheckinRepository;
  let currentTime: Date;
  let state: {
    regStatus: string;
    eventStatus: string;
    startTime: Date;
    endTime: Date;
  };
  let auditLogs: MockAuditCreateInput[];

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

    mockRepository = {
      findRegistrationWithEventById: async (registrationId) =>
        registrationId === REG_ID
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
                originalEndTime: state.endTime,
              },
            }
          : null,
      markAttendanceWithAudit: async ({ registrationId, eventId, actorId, previousStatus, ipAddress }) => {
        if (registrationId !== REG_ID || state.regStatus !== previousStatus) {
          return false;
        }
        state.regStatus = 'ASISTIO';
        auditLogs.push({
          actorId,
          action: 'CHECKIN_SCANNED',
          targetEntity: 'EventRegistration',
          targetId: registrationId,
          payload: {
            eventId,
            previousStatus,
            newStatus: 'ASISTIO',
          },
          ipAddress,
        });
        return true;
      },
      findAttendeeFullName: async () => 'Diana Prince',
    };

    service = new CheckinServiceImpl(
      mockRepository,
      'secret-key-123456',
      () => currentTime,
    );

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

  it('GET /credential/:id returns 200 to holder, 401 anonymous, and 404 anti-IDOR to third parties or admins', async () => {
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

  it('GET /credential/:id returns 409 when the registration or event was cancelled', async () => {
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

  it('POST /scan allows organizer and APROBADOR, rejects concurrent race with 409, and blocks pure ADMINISTRADOR with 403', async () => {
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

    // HTTP concurrency: simultaneous organizer and approver -> one 200 and one 409
    const [scanA, scanB] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/checkin/scan',
        headers: { authorization: tokenFor(ORG_ID, 'DOCENTE', ['PUBLICADOR']) },
        payload: { token: cred.token },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/checkin/scan',
        headers: { authorization: tokenFor('approver-user', 'MODERADOR', ['APROBADOR']) },
        payload: { token: cred.token },
      }),
    ]);
    expect([scanA.statusCode, scanB.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);

    const winner = scanA.statusCode === 200 ? scanA : scanB;
    expect(winner.json().status).toBe('ASISTIO');
    expect(winner.json().attendeeName).toBe('Diana Prince');
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0].ipAddress).toBe('127.0.0.1');
    expect(JSON.stringify(auditLogs[0])).not.toContain('Diana Prince');
    expect(JSON.stringify(auditLogs[0])).not.toContain(cred.token);
  });

  it('POST /scan enforces exact [-1 h, +4 h] boundaries and rejects expired credentials with 422', async () => {
    const cred = await service.generateCredential(REG_ID, USER_ID);
    const exactOneHourBefore = state.startTime.getTime() - 60 * 60 * 1000;
    const exactFourHoursAfter = state.endTime.getTime() + 4 * 60 * 60 * 1000;
    const orgHeader = { authorization: tokenFor(ORG_ID, 'DOCENTE', ['PUBLICADOR']) };

    currentTime = new Date(exactOneHourBefore - 1);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/checkin/scan',
          headers: orgHeader,
          payload: { token: cred.token },
        })
      ).statusCode,
    ).toBe(409);

    currentTime = new Date(exactOneHourBefore);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/checkin/scan',
          headers: orgHeader,
          payload: { token: cred.token },
        })
      ).statusCode,
    ).toBe(200);

    state.regStatus = 'CONFIRMADA';
    currentTime = new Date(state.endTime.getTime());
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/checkin/scan',
          headers: orgHeader,
          payload: { token: cred.token },
        })
      ).statusCode,
    ).toBe(200);

    state.regStatus = 'CONFIRMADA';
    currentTime = new Date(exactFourHoursAfter);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/checkin/scan',
          headers: orgHeader,
          payload: { token: cred.token },
        })
      ).statusCode,
    ).toBe(200);

    state.regStatus = 'CONFIRMADA';
    currentTime = new Date(exactFourHoursAfter + 1);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/checkin/scan',
          headers: orgHeader,
          payload: { token: cred.token },
        })
      ).statusCode,
    ).toBe(422);
  });
});

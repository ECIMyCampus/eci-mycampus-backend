import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { checkinHttpModule } from '../../../src/modules/checkin/module';
import { CheckinServiceImpl } from '../../../src/modules/checkin/services/checkin.service';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Check-in QR API (Endpoints & RBAC)', () => {
  let app: FastifyInstance;
  let service: CheckinServiceImpl;
  let fakePrisma: any;

  const REG_ID = '11111111-1111-4111-8111-111111111111';
  const EVENT_ID = '22222222-2222-4222-8222-222222222222';
  const USER_ID = 'u-student';
  const ORG_ID = 'u-organizer';

  const tokenFor = (id: string, role: string) =>
    `Bearer ${app.jwt.sign({ id, email: `${id}@escuelaing.edu.co`, fullName: `User ${id}`, role })}`;

  beforeEach(async () => {
    fakePrisma = {
      eventRegistration: {
        findUnique: async () => ({
          id: REG_ID,
          eventId: EVENT_ID,
          userId: USER_ID,
          status: 'CONFIRMADA',
          event: {
            id: EVENT_ID,
            title: 'Taller Kubernetes',
            organizerId: ORG_ID,
            endTime: new Date(Date.now() + 3600000),
          },
        }),
        update: async () => ({ id: REG_ID, status: 'ASISTIO' }),
      },
      userProfile: {
        findUnique: async () => ({ fullName: 'Diana Prince' }),
      },
    };

    service = new CheckinServiceImpl(fakePrisma, 'secret-key-123456');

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

  it('GET /credential/:id retorna 200 con token firmado para el estudiante titular (RF-QRA-01)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/checkin/credential/${REG_ID}`,
      headers: { authorization: tokenFor(USER_ID, 'ESTUDIANTE') },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.token).toBeDefined();
    expect(body.qrPayload).toContain('ECI-QR:');
  });

  it('POST /scan permite al organizador registrar la asistencia (RF-QRA-02)', async () => {
    const cred = await service.generateCredential(REG_ID, USER_ID);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/checkin/scan',
      headers: { authorization: tokenFor(ORG_ID, 'DOCENTE') },
      payload: { token: cred.token },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ASISTIO');
    expect(body.attendeeName).toBe('Diana Prince');
  });
});

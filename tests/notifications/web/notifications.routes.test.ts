import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { notificationsHttpModule } from '../../../src/modules/notifications/module';
import { NotificationsServiceImpl } from '../../../src/modules/notifications/services/impl/notifications.service.impl';
import { InMemoryNotificationRepository } from '../support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Notifications API (Endpoints & RBAC)', () => {
  let app: FastifyInstance;
  let repository: InMemoryNotificationRepository;

  const tokenFor = (id = 'user-1', role = 'ESTUDIANTE') =>
    `Bearer ${app.jwt.sign({ id, email: `${id}@escuelaing.edu.co`, fullName: 'Test User', role })}`;

  beforeEach(async () => {
    repository = new InMemoryNotificationRepository();
    const service = new NotificationsServiceImpl(repository);

    app = await buildApp(config, () => ({
      modules: [notificationsHttpModule({ notificationsService: service })],
      dispose: async () => {},
    }));

    repository.notifications = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        userId: 'user-1',
        title: 'Inscripción Confirmada',
        message: 'Tu cupo ha sido reservado para Hackathon ECI',
        type: 'RESERVA_CONFIRMADA',
        isRead: false,
        readAt: null,
        linkUrl: '/events/1',
        createdAt: new Date().toISOString(),
      },
    ];
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('rejects with 401 when attempting to query notifications without authentication', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/notifications',
    });
    expect(res.statusCode).toBe(401);
  });

  it('GET /api/v1/notifications returns list and unread count for authenticated user (RF-NOT-01)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/notifications',
      headers: { authorization: tokenFor('user-1') },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.unreadCount).toBe(1);
    expect(body.notifications).toHaveLength(1);
    expect(body.notifications[0].title).toBe('Inscripción Confirmada');
  });

  it('PATCH /api/v1/notifications/:id/read marks notification as read (RF-NOT-02)', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/notifications/11111111-1111-4111-8111-111111111111/read',
      headers: { authorization: tokenFor('user-1') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toContain('marcada como leída');
  });

  it('PATCH /api/v1/notifications/read-all marks all notifications as read (RF-NOT-02)', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/notifications/read-all',
      headers: { authorization: tokenFor('user-1') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toContain('marcadas como leídas');
  });
});

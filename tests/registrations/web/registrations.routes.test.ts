import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { registrationsHttpModule } from '../../../src/modules/registrations/module';
import { RegistrationsServiceImpl } from '../../../src/modules/registrations/services/impl/registrations.service.impl';
import { InMemoryRegistrationRepository } from '../support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Registrations API (Endpoints, Itinerario, Favoritos y Concurrencia)', () => {
  let app: FastifyInstance;
  let repository: InMemoryRegistrationRepository;

  const tokenFor = (id = 'user-1', role = 'ESTUDIANTE') =>
    `Bearer ${app.jwt.sign({ id, email: `${id}@escuelaing.edu.co`, fullName: `User ${id}`, role })}`;

  const FUTURE_START = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const FUTURE_END = new Date(FUTURE_START.getTime() + 2 * 60 * 60 * 1000);
  const EVENT_ID = '11111111-1111-4111-8111-111111111111';

  beforeEach(async () => {
    repository = new InMemoryRegistrationRepository();
    const service = new RegistrationsServiceImpl(repository);

    app = await buildApp(config, () => ({
      modules: [registrationsHttpModule({ registrationsService: service })],
      dispose: async () => {},
    }));

    repository.events = [
      {
        id: EVENT_ID,
        title: 'Taller Big Data',
        status: 'PUBLICADO',
        startTime: FUTURE_START,
        endTime: FUTURE_END,
        maxCapacity: 5,
        availableCapacity: 5,
        organizerId: 'org-user',
      },
    ];

    repository.attendeesMap.set(EVENT_ID, [
      {
        registrationId: '22222222-2222-4222-8222-222222222222',
        userId: 'student-1',
        fullName: 'Carlos Gómez',
        email: 'carlos.gomez@escuelaing.edu.co',
        status: 'CONFIRMADA',
        registeredAt: new Date().toISOString(),
      },
    ]);
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('rechaza 401 si no se envía autorización', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/registrations/events/${EVENT_ID}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it('POST /events/:id reserva cupo exitosamente (201 Created)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/registrations/events/${EVENT_ID}`,
      headers: { authorization: tokenFor('student-1') },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.status).toBe('CONFIRMADA');
    expect(body.eventId).toBe(EVENT_ID);
  });

  it('DELETE /events/:id cancela cupo voluntariamente (200 OK)', async () => {
    // Primero reservar
    await app.inject({
      method: 'POST',
      url: `/api/v1/registrations/events/${EVENT_ID}`,
      headers: { authorization: tokenFor('student-1') },
    });

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/registrations/events/${EVENT_ID}`,
      headers: { authorization: tokenFor('student-1') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toContain('Inscripción cancelada');
  });

  it('GET /itinerary retorna itinerario del usuario autenticado (RF-USR-02A)', async () => {
    await app.inject({
      method: 'POST',
      url: `/api/v1/registrations/events/${EVENT_ID}`,
      headers: { authorization: tokenFor('student-1') },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/registrations/itinerary',
      headers: { authorization: tokenFor('student-1') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(1);
  });

  it('POST & DELETE /favorites/:id y GET /favorites gestiona favoritos (RF-USR-02B)', async () => {
    // Agregar favorito
    const addRes = await app.inject({
      method: 'POST',
      url: `/api/v1/registrations/favorites/${EVENT_ID}`,
      headers: { authorization: tokenFor('student-1') },
    });
    expect(addRes.statusCode).toBe(200);

    // Consultar favoritos
    const getRes = await app.inject({
      method: 'GET',
      url: '/api/v1/registrations/favorites',
      headers: { authorization: tokenFor('student-1') },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json()).toHaveLength(1);

    // Remover favorito
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/registrations/favorites/${EVENT_ID}`,
      headers: { authorization: tokenFor('student-1') },
    });
    expect(delRes.statusCode).toBe(200);
  });

  it('GET /events/:id/attendees retorna lista de asistentes al organizador (RF-INS-05)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/registrations/events/${EVENT_ID}/attendees`,
      headers: { authorization: tokenFor('org-user') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().totalAttendees).toBe(1);
  });

  it('GET /events/:id/attendees/export descarga archivo CSV con Content-Type text/csv (RF-INS-05)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/registrations/events/${EVENT_ID}/attendees/export`,
      headers: { authorization: tokenFor('org-user') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('attachment; filename=');
    expect(res.body).toContain('Carlos Gómez');
  });

  describe('Concurrencia y Aislamiento de Capacidad (RNF-CAP-01, RN-023)', () => {
    it('30 peticiones concurrentes sobre 5 cupos asigna exactamente 5 y rechaza las 25 restantes sin sobrecupo', async () => {
      const promises = Array.from({ length: 30 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: `/api/v1/registrations/events/${EVENT_ID}`,
          headers: { authorization: tokenFor(`concur-user-${i}`) },
        }),
      );

      const responses = await Promise.all(promises);

      const successful = responses.filter((r) => r.statusCode === 201);
      const rejected = responses.filter((r) => r.statusCode === 422);

      expect(successful).toHaveLength(5); // Exactamente los 5 cupos
      expect(rejected).toHaveLength(25); // Los restantes rechazados inmediatamente

      const event = await repository.findEventForRegistration(EVENT_ID);
      expect(event?.availableCapacity).toBe(0); // Cero sobrecupo
    });
  });
});

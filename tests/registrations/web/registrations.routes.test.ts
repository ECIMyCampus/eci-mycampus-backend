import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { registrationsHttpModule } from '../../../src/modules/registrations/module';
import { RegistrationsServiceImpl } from '../../../src/modules/registrations/services/impl/registrations.service.impl';
import type { UserCapability } from '../../../src/shared/security/identity';
import { InMemoryRegistrationRepository } from '../support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Registrations API (Endpoints, Itinerary, Favorites, and Concurrency)', () => {
  let app: FastifyInstance;
  let repository: InMemoryRegistrationRepository;

  const tokenFor = (id = 'user-1', role = 'ESTUDIANTE', permissions: UserCapability[] = []) =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@escuelaing.edu.co`,
      fullName: `User ${id}`,
      role,
      permissions,
    })}`;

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

  it('rejects with 401 when no authorization header is sent', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/registrations/events/${EVENT_ID}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it('POST /events/:id reserves a seat successfully (201 Created)', async () => {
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

  it('DELETE /events/:id voluntarily cancels seat (200 OK)', async () => {
    // Reserve first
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

  it('GET /itinerary returns authenticated user itinerary (RF-USR-02A)', async () => {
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

  it('POST & DELETE /favorites/:id and GET /favorites manage favorites (RF-USR-02B)', async () => {
    // Add favorite
    const addRes = await app.inject({
      method: 'POST',
      url: `/api/v1/registrations/favorites/${EVENT_ID}`,
      headers: { authorization: tokenFor('student-1') },
    });
    expect(addRes.statusCode).toBe(200);

    // List favorites
    const getRes = await app.inject({
      method: 'GET',
      url: '/api/v1/registrations/favorites',
      headers: { authorization: tokenFor('student-1') },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json()).toHaveLength(1);

    // Remove favorite
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/registrations/favorites/${EVENT_ID}`,
      headers: { authorization: tokenFor('student-1') },
    });
    expect(delRes.statusCode).toBe(200);
  });

  it('GET /events/:id/attendees and /export allow organizer, enforce 401/404, and block non-owners with 403', async () => {
    const missingEventId = '99999999-9999-4999-8999-999999999999';

    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/registrations/events/${EVENT_ID}/attendees` })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/registrations/events/${EVENT_ID}/attendees/export` }))
        .statusCode,
    ).toBe(401);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/registrations/events/${missingEventId}/attendees`,
          headers: { authorization: tokenFor('org-user', 'DOCENTE', ['PUBLICADOR']) },
        })
      ).statusCode,
    ).toBe(404);

    for (const nonOwner of [
      { id: 'admin-1', role: 'ADMIN', permissions: ['ADMINISTRADOR'] as UserCapability[] },
      { id: 'mod-1', role: 'MODERADOR', permissions: ['APROBADOR'] as UserCapability[] },
      { id: 'super-1', role: 'ADMIN', permissions: ['ADMINISTRADOR', 'APROBADOR', 'PUBLICADOR'] as UserCapability[] },
      { id: 'student-other', role: 'ESTUDIANTE', permissions: [] as UserCapability[] },
    ]) {
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/registrations/events/${EVENT_ID}/attendees`,
            headers: { authorization: tokenFor(nonOwner.id, nonOwner.role, nonOwner.permissions) },
          })
        ).statusCode,
      ).toBe(403);

      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/registrations/events/${EVENT_ID}/attendees/export`,
            headers: { authorization: tokenFor(nonOwner.id, nonOwner.role, nonOwner.permissions) },
          })
        ).statusCode,
      ).toBe(403);
    }
    expect(repository.exportAudits).toHaveLength(0);

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/v1/registrations/events/${EVENT_ID}/attendees`,
      headers: { authorization: tokenFor('org-user', 'DOCENTE', ['PUBLICADOR']) },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().totalAttendees).toBe(1);

    const exportRes = await app.inject({
      method: 'GET',
      url: `/api/v1/registrations/events/${EVENT_ID}/attendees/export`,
      headers: { authorization: tokenFor('org-user', 'DOCENTE', ['PUBLICADOR']) },
    });
    expect(exportRes.statusCode).toBe(200);
    expect(exportRes.headers['content-type']).toContain('text/csv');
    expect(exportRes.headers['content-disposition']).toContain('attachment; filename=');
    expect(exportRes.headers['x-content-type-options']).toBe('nosniff');
    expect(exportRes.body.startsWith('\uFEFFNombre Completo,Correo Institucional,Estado,Fecha de Registro')).toBe(true);
    expect(exportRes.body).toContain('Carlos Gómez');
    expect(exportRes.body).not.toContain('ID Asistente');
    expect(repository.exportAudits).toHaveLength(1);
    expect(repository.exportAudits[0]).toMatchObject({
      eventId: EVENT_ID,
      actorId: 'org-user',
      totalAttendees: 1,
      ipAddress: '127.0.0.1',
    });

    // Verificar protección anti Formula Injection, omisión de userId y exclusión de CANCELADA
    repository.attendeesMap.set(EVENT_ID, [
      {
        registrationId: '33333333-3333-4333-8333-333333333333',
        userId: 'u-formula',
        fullName: '=1+1',
        email: '@attacker.escuelaing.edu.co',
        status: 'CONFIRMADA',
        registeredAt: '2026-12-10T10:00:00.000Z',
      },
      {
        registrationId: '44444444-4444-4444-8444-444444444444',
        userId: 'u-cancelled',
        fullName: 'Usuario Cancelado',
        email: 'cancelado@escuelaing.edu.co',
        status: 'CANCELADA',
        registeredAt: '2026-12-10T11:00:00.000Z',
      },
    ]);
    const formulaExportRes = await app.inject({
      method: 'GET',
      url: `/api/v1/registrations/events/${EVENT_ID}/attendees/export`,
      headers: { authorization: tokenFor('org-user', 'DOCENTE', ['PUBLICADOR']) },
    });
    expect(formulaExportRes.statusCode).toBe(200);
    expect(formulaExportRes.body).toContain('"\'=1+1","\'@attacker.escuelaing.edu.co"');
    expect(formulaExportRes.body).not.toContain('u-formula');
    expect(formulaExportRes.body).not.toContain('Usuario Cancelado');
  });

  describe('Concurrency and Capacity Isolation (RNF-CAP-01, RN-023)', () => {
    it('30 concurrent requests over 5 spots assign exactly 5 and reject remaining 25 without overbooking', async () => {
      const promises = Array.from({ length: 30 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: `/api/v1/registrations/events/${EVENT_ID}`,
          headers: { authorization: tokenFor(`concur-user-${i}`) },
        }),
      );

      const responses = await Promise.all(promises);

      const successful = responses.filter((r) => r.statusCode === 201);
      const rejected = responses.filter((r) => r.statusCode === 409);

      expect(successful).toHaveLength(5); // Exactly the 5 spots
      expect(rejected).toHaveLength(25); // Remaining rejected with 409 Conflict

      const event = await repository.findEventForRegistration(EVENT_ID);
      expect(event?.availableCapacity).toBe(0); // Zero overbooking
    });

    it('rejects 422 for LIBRE (requiresRegistration=false), 403 for foreign EXCLUSIVO_FACULTAD, and 409 on double cancel', async () => {
      const freeEventId = '44444444-4444-4444-8444-444444444444';
      const facultyEventId = '55555555-5555-4555-8555-555555555555';
      repository.events.push(
        {
          id: freeEventId,
          title: 'Feria Campus Libre',
          status: 'PUBLICADO',
          accessType: 'LIBRE',
          requiresRegistration: false,
          facultyId: null,
          startTime: FUTURE_START,
          endTime: FUTURE_END,
          maxCapacity: null,
          availableCapacity: null,
          organizerId: 'org-user',
        },
        {
          id: facultyEventId,
          title: 'Asamblea Ingeniería de Sistemas',
          status: 'PUBLICADO',
          accessType: 'EXCLUSIVO_FACULTAD',
          requiresRegistration: true,
          facultyId: 'fac-sistemas',
          startTime: FUTURE_START,
          endTime: FUTURE_END,
          maxCapacity: 10,
          availableCapacity: 10,
          organizerId: 'org-user',
        },
      );

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/registrations/events/${freeEventId}`,
            headers: { authorization: tokenFor('student-1') },
          })
        ).statusCode,
      ).toBe(422);

      repository.users.set('student-civil', { isActive: true, facultyId: 'fac-civil' });
      repository.users.set('student-sistemas', { isActive: true, facultyId: 'fac-sistemas' });

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/registrations/events/${facultyEventId}`,
            headers: { authorization: tokenFor('student-civil') },
          })
        ).statusCode,
      ).toBe(403);

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/registrations/events/${facultyEventId}`,
            headers: { authorization: tokenFor('student-sistemas') },
          })
        ).statusCode,
      ).toBe(201);

      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/api/v1/registrations/events/${facultyEventId}`,
            headers: { authorization: tokenFor('student-sistemas') },
          })
        ).statusCode,
      ).toBe(200);

      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/api/v1/registrations/events/${facultyEventId}`,
            headers: { authorization: tokenFor('student-sistemas') },
          })
        ).statusCode,
      ).toBe(409);
    });
  });
});

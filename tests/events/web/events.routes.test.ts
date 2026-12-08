import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../../src/app';
import { eventsHttpModule } from '../../../src/modules/events/module';
import type { AppConfig } from '../../../src/config/env';
import type { UserRole } from '../../../src/modules/events/models/domain/enums';
import { EventsServiceImpl } from '../../../src/modules/events/services/impl/events.service.impl';
import { EventValidatorImpl } from '../../../src/modules/events/validators/impl/event.validator.impl';
import {
  buildEvent,
  EVENT_ID,
  InMemoryEventRepository,
  InMemoryRegistrationRepository,
  InMemoryReportRepository,
  NOW,
  RecordingPublisher,
} from '../support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
  publicWebUrl: 'https://mycampus.example.edu',
};

const validBody = {
  title: 'Taller de Docker',
  description: 'Introducción práctica a contenedores',
  category: 'ACADEMICO',
  buildingId: 'BLQ-B',
  specificLocation: 'Sala B-201',
  startTime: '2026-11-20T14:00:00.000Z',
  endTime: '2026-11-20T16:00:00.000Z',
  requiresRegistration: true,
  maxCapacity: 30,
};

describe('Events API (rutas + guards + GlobalErrorHandler)', () => {
  let app: FastifyInstance;
  let events: InMemoryEventRepository;
  let registrations: InMemoryRegistrationRepository;
  let service: EventsServiceImpl;

  const tokenFor = (role: UserRole, id = 'student-1') =>
    `Bearer ${app.jwt.sign({ id, email: `${id}@mail.escuelaing.edu.co`, fullName: 'Usuario Test', role })}`;

  beforeEach(async () => {
    events = new InMemoryEventRepository();
    registrations = new InMemoryRegistrationRepository();
    const reports = new InMemoryReportRepository();
    service = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(registrations, reports),
      new RecordingPublisher(),
      () => NOW,
    );
    app = await buildApp(config, () => ({
      modules: [eventsHttpModule(service, config.publicWebUrl)],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('GET /radar exige autenticación (401 sin token o inválido, 200 autenticado)', async () => {
    events.events.set(EVENT_ID, buildEvent());

    expect((await app.inject({ method: 'GET', url: '/api/v1/events/radar' })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/events/radar',
          headers: { authorization: 'Bearer token.invalido' },
        })
      ).statusCode,
    ).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events/radar',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()[0]).toMatchObject({ id: EVENT_ID, registrationsCount: 0, price: '0.00' });
  });

  it('GET /radar con categoría inválida responde 400 con ErrorResponseDTO', async () => {
    // Act
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events/radar?category=FIESTA',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    // Assert
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ status: 400, error: 'Bad Request', path: '/api/v1/events/radar?category=FIESTA' });
    expect(res.json().detalles[0].campo).toContain('category');
  });

  it('POST / sin token responde 401', async () => {
    // Act
    const res = await app.inject({ method: 'POST', url: '/api/v1/events', payload: validBody });
    // Assert
    expect(res.statusCode).toBe(401);
    expect(res.json().mensaje).toBeDefined();
  });

  it('POST / con rol INVITADO responde 403', async () => {
    // Act
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      payload: validBody,
      headers: { authorization: tokenFor('INVITADO') },
    });
    // Assert
    expect(res.statusCode).toBe(403);
  });

  it('POST / con campos no permitidos (mass assignment) responde 400', async () => {
    // Act
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      payload: { ...validBody, status: 'PUBLICADO' },
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    // Assert
    expect(res.statusCode).toBe(400);
  });

  it('POST / válido responde 201 y queda PENDIENTE_APROBACION', async () => {
    // Act
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      payload: validBody,
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    // Assert
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: 'PENDIENTE_APROBACION', organizerName: 'Usuario Test' });
  });

  it('POST / con fin anterior al inicio responde 422', async () => {
    // Act
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      payload: { ...validBody, endTime: '2026-11-20T13:00:00.000Z' },
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    // Assert
    expect(res.statusCode).toBe(422);
  });

  it('PATCH /:id/approve exige rol MODERADOR o ADMIN (403)', async () => {
    // Arrange
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION' }));
    // Act
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${EVENT_ID}/approve`,
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    // Assert
    expect(res.statusCode).toBe(403);
  });

  it('PATCH /:id/approve por un moderador responde 200', async () => {
    // Arrange
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION' }));
    // Act
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${EVENT_ID}/approve`,
      headers: { authorization: tokenFor('MODERADOR', 'mod-1') },
    });
    // Assert
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('PUBLICADO');
  });

  it('PATCH /:id/approve sobre un evento inexistente responde 404', async () => {
    // Act
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${EVENT_ID}/approve`,
      headers: { authorization: tokenFor('ADMIN', 'admin-1') },
    });
    // Assert
    expect(res.statusCode).toBe(404);
  });

  it('POST /:id/register responde 201 y luego 409 al repetir', async () => {
    // Arrange
    events.events.set(EVENT_ID, buildEvent());
    const request = {
      method: 'POST' as const,
      url: `/api/v1/events/${EVENT_ID}/register`,
      headers: { authorization: tokenFor('ESTUDIANTE') },
    };
    // Act
    const first = await app.inject(request);
    const second = await app.inject(request);
    // Assert
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(409);
  });

  it('POST /:id/register con id no UUID responde 400', async () => {
    // Act
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/events/abc/register',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    // Assert
    expect(res.statusCode).toBe(400);
  });

  it('GET /:id y GET /:id/calendar.ics exigen sesión y preservan contratos con JWT válido', async () => {
    events.events.set(EVENT_ID, buildEvent());

    expect((await app.inject({ method: 'GET', url: `/api/v1/events/${EVENT_ID}` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/v1/events/${EVENT_ID}/calendar.ics` })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/events/${EVENT_ID}/calendar.ics`,
          headers: { authorization: 'Bearer corrupto' },
        })
      ).statusCode,
    ).toBe(401);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${EVENT_ID}`,
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ id: EVENT_ID, temporalStatus: 'PROXIMO', isLive: false });

    const ics = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${EVENT_ID}/calendar.ics`,
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(ics.statusCode).toBe(200);
    expect(ics.headers['content-type']).toContain('text/calendar');
    expect(ics.body).toContain('BEGIN:VCALENDAR');
    expect(ics.body).toContain('Hackathon ECI 2026');
  });

  it('GET /:id/opengraph cumple D-09 sin consultar Event ni filtrar datos y usa PUBLIC_WEB_URL', async () => {
    const getByIdSpy = vi.spyOn(service, 'getEventById');

    const badUuid = await app.inject({ method: 'GET', url: '/api/v1/events/no-es-uuid/opengraph' });
    expect(badUuid.statusCode).toBe(400);
    expect(badUuid.json()).toMatchObject({ status: 400, error: 'Bad Request' });

    const privateId = '22222222-2222-4222-8222-222222222222';
    const pendingId = '33333333-3333-4333-8333-333333333333';
    const missingId = '44444444-4444-4444-8444-444444444444';

    events.events.set(
      EVENT_ID,
      buildEvent({
        id: EVENT_ID,
        title: 'Publicado Secreto',
        description: 'Descripción confidencial publicado',
        specificLocation: 'Salón Z-901',
        imageUrl: 'https://cdn.example.org/poster-publico.png',
      }),
    );
    events.events.set(
      privateId,
      buildEvent({
        id: privateId,
        isPublic: false,
        accessType: 'EXCLUSIVO_FACULTAD',
        title: 'Reunión Privada Facultad',
        description: 'Descripción privada facultad',
        specificLocation: 'Salón P-101',
        imageUrl: 'https://cdn.example.org/poster-privado.png',
      }),
    );
    events.events.set(
      pendingId,
      buildEvent({
        id: pendingId,
        status: 'PENDIENTE_APROBACION',
        title: 'Propuesta Pendiente Secreta',
        description: 'Descripción pendiente secreta',
        specificLocation: 'Salón Q-302',
        imageUrl: 'https://cdn.example.org/poster-pendiente.png',
      }),
    );

    for (const id of [EVENT_ID, privateId, pendingId, missingId]) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/events/${id}/opengraph` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toEqual({
        ogTitle: 'ECI MyCampus — Actividad de la comunidad',
        ogDescription:
          'Inicia sesión con tu cuenta institucional de la Escuela Colombiana de Ingeniería para ver los detalles de esta actividad.',
        ogType: 'website',
        ogUrl: `https://mycampus.example.edu/eventos/${id}`,
        ogImage: 'https://mycampus.example.edu/assets/default-event.png',
        ogSiteName: 'ECI MyCampus',
      });
      expect(new URL(body.ogUrl).protocol).toBe('https:');
      expect(new URL(body.ogImage).protocol).toBe('https:');
      expect(body.eventStartTime).toBeUndefined();
      expect(body.eventEndTime).toBeUndefined();
      expect(body.location).toBeUndefined();
      expect(res.body).not.toContain('ecimycampus.escuelaing.edu.co');
      expect(res.body).not.toContain('confidencial');
      expect(res.body).not.toContain('Privada');
      expect(res.body).not.toContain('Pendiente');
      expect(res.body).not.toContain('Salón');
      expect(res.body).not.toContain('cdn.example.org');
    }

    expect(getByIdSpy).not.toHaveBeenCalled();

    for (const unconfiguredWebUrl of [undefined, '   ']) {
      const appWithoutPublicOrigin = await buildApp(
        { ...config, publicWebUrl: unconfiguredWebUrl },
        () => ({ modules: [eventsHttpModule(service)], dispose: async () => {} }),
      );
      try {
        const ogWithoutOrigin = await appWithoutPublicOrigin.inject({
          method: 'GET',
          url: `/api/v1/events/${EVENT_ID}/opengraph`,
        });
        expect(ogWithoutOrigin.statusCode).toBe(200);
        const ogBody = ogWithoutOrigin.json();
        expect(ogBody).toEqual({
          ogTitle: 'ECI MyCampus — Actividad de la comunidad',
          ogDescription:
            'Inicia sesión con tu cuenta institucional de la Escuela Colombiana de Ingeniería para ver los detalles de esta actividad.',
          ogType: 'website',
          ogSiteName: 'ECI MyCampus',
        });
        expect('ogUrl' in ogBody).toBe(false);
        expect('ogImage' in ogBody).toBe(false);
        expect(ogWithoutOrigin.body).not.toContain('/eventos/');
        expect(ogWithoutOrigin.body).not.toContain('/assets/default-event.png');
        expect(ogWithoutOrigin.body).not.toContain('ecimycampus.escuelaing.edu.co');
      } finally {
        await appWithoutPublicOrigin.close();
      }
    }
  });

  it('PATCH /:id/reject por un moderador guarda el motivo', async () => {
    // Arrange
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION' }));
    // Act
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${EVENT_ID}/reject`,
      payload: { reason: 'Información incompleta del lugar' },
      headers: { authorization: tokenFor('MODERADOR', 'mod-1') },
    });
    // Assert
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'RECHAZADO', rejectionReason: 'Información incompleta del lugar' });
  });

  it('PATCH /:id/cancel sobre un evento ya cancelado responde 422', async () => {
    // Arrange
    events.events.set(EVENT_ID, buildEvent({ status: 'CANCELADO' }));
    // Act
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${EVENT_ID}/cancel`,
      headers: { authorization: tokenFor('ESTUDIANTE', 'organizer-1') },
    });
    // Assert
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('Unprocessable Entity');
  });

  it('POST /:id/reports responde 201', async () => {
    // Arrange
    events.events.set(EVENT_ID, buildEvent());
    // Act
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${EVENT_ID}/reports`,
      payload: { reason: 'Evento falso', description: 'El salón no existe' },
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    // Assert
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: 'RECIBIDO', reason: 'Evento falso' });
  });

  it('JSON malformado responde 400', async () => {
    // Act
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      payload: '{"title":',
      headers: { authorization: tokenFor('ESTUDIANTE'), 'content-type': 'application/json' },
    });
    // Assert
    expect(res.statusCode).toBe(400);
    expect(res.json().status).toBe(400);
  });

  it('un token inválido responde 401 directamente sin caer a visitante en rutas protegidas y públicas', async () => {
    const protectedRes = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${EVENT_ID}/register`,
      headers: { authorization: 'Bearer token.invalido.x' },
    });
    expect(protectedRes.statusCode).toBe(401);

    const openGraphWithBadJwt = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${EVENT_ID}/opengraph`,
      headers: { authorization: 'Bearer token.invalido.x' },
    });
    expect(openGraphWithBadJwt.statusCode).toBe(401);
  });

  it('PUT /api/v1/events/:id actualiza detalles del evento (RF-EVT-04)', async () => {
    events.events.set(EVENT_ID, buildEvent({ organizerId: 'organizer-1' }));

    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/events/${EVENT_ID}`,
      headers: { authorization: tokenFor('ESTUDIANTE', 'organizer-1') },
      payload: { title: 'Hackathon ECI 2026 - Edición Primavera' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().title).toBe('Hackathon ECI 2026 - Edición Primavera');
  });

  it('PATCH /api/v1/events/:id/extend amplía horario validando tope (RF-EVT-06, RN-008)', async () => {
    const base = buildEvent({
      organizerId: 'organizer-1',
      startTime: new Date('2026-11-20T10:00:00.000Z'),
      endTime: new Date('2026-11-20T12:00:00.000Z'),
      originalEndTime: new Date('2026-11-20T12:00:00.000Z'),
    });
    events.events.set(EVENT_ID, base);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${EVENT_ID}/extend`,
      headers: { authorization: tokenFor('ESTUDIANTE', 'organizer-1') },
      payload: { newEndTime: '2026-11-20T14:00:00.000Z' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().endTime).toBe('2026-11-20T14:00:00.000Z');
  });

  it('POST /api/v1/events/:id/duplicate clona evento a BORRADOR para su organizador (RF-EVT-08)', async () => {
    events.events.set(EVENT_ID, buildEvent());

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${EVENT_ID}/duplicate`,
      headers: { authorization: tokenFor('ESTUDIANTE', 'organizer-1') },
      payload: {
        startTime: '2026-12-05T10:00:00.000Z',
        endTime: '2026-12-05T12:00:00.000Z',
      },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().status).toBe('BORRADOR');
    expect(res.json().title).toContain('(Copia)');
  });

  it('POST /api/v1/events/validate-poster valida pósters por magic bytes (RF-EVT-12, RNF-SEG-07)', async () => {
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]).toString('base64');

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/events/validate-poster',
      headers: { authorization: tokenFor('ESTUDIANTE') },
      payload: { base64Data: pngBase64 },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ isValid: true, detectedFormat: 'PNG' });
  });

  it('GET /api/v1/events/organizer/my-events lista eventos del organizador (RF-EVT-07)', async () => {
    const myEvt = buildEvent({ id: 'my-evt-1', organizerId: 'org-123' });
    events.events.set(myEvt.id!, myEvt);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events/organizer/my-events',
      headers: { authorization: tokenFor('ESTUDIANTE', 'org-123') },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(1);
    expect(res.json()[0].id).toBe('my-evt-1');
  });

  it('rutas inexistentes responden 404 con el formato estándar', async () => {
    // Act
    const res = await app.inject({ method: 'GET', url: '/api/v1/nada' });
    // Assert
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ status: 404, error: 'Not Found' });
  });
});

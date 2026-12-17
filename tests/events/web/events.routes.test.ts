import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../../src/app';
import { eventsHttpModule } from '../../../src/modules/events/module';
import type { AppConfig } from '../../../src/config/env';
import type { UserRole } from '../../../src/modules/events/models/domain/enums';
import { EventConflictServiceImpl } from '../../../src/modules/events/services/impl/event-conflict.service.impl';
import { EventsServiceImpl } from '../../../src/modules/events/services/impl/events.service.impl';
import { ImageUploadServiceImpl } from '../../../src/modules/events/services/impl/image-upload.service.impl';
import { EventValidatorImpl } from '../../../src/modules/events/validators/impl/event.validator.impl';
import { NotificationsServiceImpl } from '../../../src/modules/notifications/services/impl/notifications.service.impl';
import { SharpImageProcessor } from '../../../src/shared/persistence/storage/sharp-image-processor';
import {
  buildMultipartImagePayload,
  createRealImageBuffer,
  InMemoryBlobStorageAdapter,
} from '../../helpers/image-fixtures';
import { InMemoryNotificationRepository } from '../../notifications/support/fixtures';
import {
  buildEvent,
  createUnifiedRegistrationsServiceForEventsTests,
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
  let notifications: InMemoryNotificationRepository;
  let blobStorage: InMemoryBlobStorageAdapter;
  let service: EventsServiceImpl;

  const tokenFor = (role: UserRole, id = 'student-1', permissions?: string[], facultyId?: string) =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@mail.escuelaing.edu.co`,
      fullName: 'Usuario Test',
      role,
      ...(permissions !== undefined ? { permissions } : {}),
      ...(facultyId !== undefined ? { facultyId } : {}),
    })}`;

  beforeEach(async () => {
    events = new InMemoryEventRepository();
    registrations = new InMemoryRegistrationRepository();
    events.registrationRepository = registrations;
    notifications = new InMemoryNotificationRepository();
    blobStorage = new InMemoryBlobStorageAdapter();
    const reports = new InMemoryReportRepository();
    const notificationsService = new NotificationsServiceImpl(notifications);
    service = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      new RecordingPublisher(),
      new EventConflictServiceImpl(events),
      new ImageUploadServiceImpl({
        imageProcessor: new SharpImageProcessor(),
        blobStorage,
      }),
      () => NOW,
      notificationsService,
      events,
      createUnifiedRegistrationsServiceForEventsTests(events, registrations, notificationsService, () => NOW),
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

  it('PATCH /:id/approve exige capacidad APROBADOR (403) y prohíbe autoaprobación', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION', organizerId: 'owner-1' }));

    for (const token of [
      tokenFor('ESTUDIANTE'),
      tokenFor('DOCENTE', 'pub-1', ['PUBLICADOR']),
      tokenFor('ADMIN', 'admin-pure', ['ADMINISTRADOR']),
      tokenFor('MODERADOR', 'owner-1', ['APROBADOR']),
    ]) {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/events/${EVENT_ID}/approve`,
        headers: { authorization: token },
      });
      expect(res.statusCode).toBe(403);
    }
  });

  it('PATCH /:id/approve por un APROBADOR distinto al propietario responde 200', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION', organizerId: 'owner-1' }));
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${EVENT_ID}/approve`,
      headers: { authorization: tokenFor('DOCENTE', 'mod-1', ['APROBADOR']) },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('PUBLICADO');
  });

  it('PATCH /:id/approve sobre evento inexistente o BORRADOR responde 404', async () => {
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${EVENT_ID}/approve`,
          headers: { authorization: tokenFor('DOCENTE', 'mod-1', ['APROBADOR']) },
        })
      ).statusCode,
    ).toBe(404);

    events.events.set(EVENT_ID, buildEvent({ status: 'BORRADOR', organizerId: 'owner-1' }));
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${EVENT_ID}/approve`,
          headers: { authorization: tokenFor('DOCENTE', 'mod-1', ['APROBADOR']) },
        })
      ).statusCode,
    ).toBe(404);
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
    expect(ics.headers['content-disposition']).toBe(`attachment; filename="evento_${EVENT_ID}.ics"`);
    expect(ics.body).toContain('BEGIN:VCALENDAR');
    expect(ics.body).toContain('BEGIN:VTIMEZONE');
    expect(ics.body).toContain('TZID:America/Bogota');
    expect(ics.body).toContain('STATUS:CONFIRMED');
    expect(ics.body).toContain('Hackathon ECI 2026');
  });

  it('PR-3.9: rechaza :id inválido con 400 sin consultar evento y exporta VTIMEZONE America/Bogota, STATUS:CANCELLED y dirección configurable', async () => {
    const getByIdSpy = vi.spyOn(service, 'getEventById');

    for (const badId of [
      'no-es-uuid',
      '12345',
      '12345678-1234-1234-1234-123456789012',
      '00000000-0000-0000-0000-000000000000',
    ]) {
      const badRes = await app.inject({
        method: 'GET',
        url: `/api/v1/events/${badId}/calendar.ics`,
        headers: { authorization: tokenFor('ESTUDIANTE') },
      });
      expect(badRes.statusCode, `Se esperaba 400 para :id=${badId}`).toBe(400);
      expect(badRes.json()).toMatchObject({ status: 400, error: 'Bad Request' });
    }
    expect(getByIdSpy).not.toHaveBeenCalled();

    const cancelledId = 'c4c4c4c4-4444-4444-8444-444444444444';
    events.events.set(
      cancelledId,
      buildEvent({
        id: cancelledId,
        organizerId: 'org-ics',
        status: 'CANCELADO',
        cancellationReason: 'Cancelación por fuerza mayor',
        buildingId: 'BLQ-H',
        specificLocation: 'Salón H-301',
        startTime: new Date('2026-12-20T22:00:00.000Z'), // 17:00 America/Bogota
        endTime: new Date('2026-12-21T01:00:00.000Z'), // 20:00 America/Bogota
      }),
    );

    const { ICalendarGeneratorService } = await import('../../../src/modules/events');
    const configuredApp = await buildApp(config, () => ({
      modules: [
        eventsHttpModule(
          service,
          'https://campus.example.edu',
          new ICalendarGeneratorService({
            defaultAddress: 'Calle 100 # 45-20, Sede Principal',
            defaultOrganizerEmail: 'calendario@campus.example.edu',
            publicWebUrl: 'https://campus.example.edu',
          }),
        ),
      ],
      dispose: async () => {},
    }));

    try {
      const cancelledIcs = await configuredApp.inject({
        method: 'GET',
        url: `/api/v1/events/${cancelledId}/calendar.ics`,
        headers: { authorization: tokenFor('DOCENTE', 'org-ics', ['PUBLICADOR']) },
      });
      expect(cancelledIcs.statusCode).toBe(200);
      const unfolded = cancelledIcs.body.replace(/\r\n[ \t]/g, '');
      expect(unfolded).toContain('BEGIN:VTIMEZONE');
      expect(unfolded).toContain('TZID:America/Bogota');
      expect(unfolded).toContain('DTSTART;TZID=America/Bogota:20261220T170000');
      expect(unfolded).toContain('DTEND;TZID=America/Bogota:20261220T200000');
      expect(unfolded).toContain('STATUS:CANCELLED');
      expect(unfolded).toContain('LOCATION:BLQ-H - Salón H-301\\, Calle 100 # 45-20\\, Sede Principal');
      expect(unfolded).toContain('URL:https://campus.example.edu/eventos/c4c4c4c4-4444-4444-8444-444444444444');
      expect(unfolded).not.toContain('eventos@escuelaing.edu.co');
    } finally {
      await configuredApp.close();
    }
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
      payload: { reason: 'Intento sobre evento ya cancelado' },
    });
    // Assert
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('Unprocessable Entity');
  });

  it('D-11 / RN-004: PATCH /:id/cancel exige motivo obligatorio (400 Bad Request sin body, vacío o < 5 chars)', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'PUBLICADO', organizerId: 'organizer-1' }));

    const noBodyRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${EVENT_ID}/cancel`,
      headers: { authorization: tokenFor('ESTUDIANTE', 'organizer-1') },
    });
    expect(noBodyRes.statusCode).toBe(400);
    expect(noBodyRes.json().error).toBe('Bad Request');

    for (const invalidReason of ['', '     ', 'corto'.slice(0, 4)]) {
      const badRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/events/${EVENT_ID}/cancel`,
        headers: { authorization: tokenFor('ESTUDIANTE', 'organizer-1') },
        payload: { reason: invalidReason },
      });
      expect(badRes.statusCode).toBe(400);
      expect(badRes.json().error).toBe('Bad Request');
      expect(badRes.json().detalles?.length).toBeGreaterThan(0);
    }

    expect(events.events.get(EVENT_ID)?.status).toBe('PUBLICADO');
  });

  it('POST /:id/reports responde 201 con motivo de catálogo y 400 fuera de catálogo', async () => {
    // Arrange
    events.events.set(EVENT_ID, buildEvent());
    // Act
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${EVENT_ID}/reports`,
      payload: { reason: 'INFORMACION_FALSA', description: 'El salón no existe' },
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    // Assert
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: 'RECIBIDO', reason: 'INFORMACION_FALSA' });

    const invalidReasonRes = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${EVENT_ID}/reports`,
      payload: { reason: 'MOTIVO_NO_PERMITIDO', description: 'Texto cualquiera' },
      headers: { authorization: tokenFor('ESTUDIANTE', 'student-2') },
    });
    expect(invalidReasonRes.statusCode).toBe(400);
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

  it('POST /api/v1/events/validate-poster valida pósters en Base64 y multipart preservando el contrato', async () => {
    const pngBase64 = (await createRealImageBuffer('png', { width: 48, height: 48 })).toString('base64');

    const jsonRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/validate-poster',
      headers: { authorization: tokenFor('ESTUDIANTE') },
      payload: { base64Data: pngBase64 },
    });

    expect(jsonRes.statusCode).toBe(200);
    expect(jsonRes.json()).toMatchObject({ isValid: true, detectedFormat: 'PNG' });

    const webpBuffer = await createRealImageBuffer('webp', { width: 64, height: 32 });
    const multipart = buildMultipartImagePayload({
      fileBuffer: webpBuffer,
      mimeType: 'image/webp',
      filename: '../../poster-prueba.webp',
    });
    const multipartRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/validate-poster',
      headers: {
        authorization: tokenFor('ESTUDIANTE'),
        'content-type': multipart.contentType,
      },
      payload: multipart.payload,
    });
    expect(multipartRes.statusCode).toBe(200);
    expect(multipartRes.json()).toMatchObject({ isValid: true, detectedFormat: 'WEBP' });
  });

  it('POST /api/v1/events/poster-validations procesa con sharp, limpia EXIF, almacena y aplica límites 400/401/413', async () => {
    const jpegWithExif = await createRealImageBuffer('jpeg', { width: 96, height: 64, withExif: true });
    const validMultipart = buildMultipartImagePayload({
      fileBuffer: jpegWithExif,
      mimeType: 'image/jpeg',
      filename: '../../../malicious-name.jpg',
    });

    const unauthRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/poster-validations',
      headers: { 'content-type': validMultipart.contentType },
      payload: validMultipart.payload,
    });
    expect(unauthRes.statusCode).toBe(401);

    const okRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/poster-validations',
      headers: {
        authorization: tokenFor('ESTUDIANTE'),
        'content-type': validMultipart.contentType,
      },
      payload: validMultipart.payload,
    });
    expect(okRes.statusCode).toBe(200);
    const body = okRes.json();
    expect(body).toMatchObject({
      valid: true,
      mimeType: 'image/jpeg',
      width: 96,
      height: 64,
    });
    expect(body.posterUrl).toMatch(/^https:\/\/storage\.ecimycampus\.test\/posters\/[0-9a-f-]{36}\.jpg$/);
    expect(body.posterUrl).not.toContain('malicious-name');

    const stored = [...blobStorage.objects.values()][0]!;
    expect((await sharp(stored.data).metadata()).exif).toBeUndefined();

    // Rechazar SVG camuflado con MIME falso image/jpeg -> 400
    const fakeSvgMultipart = buildMultipartImagePayload({
      fileBuffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      mimeType: 'image/jpeg',
      filename: 'evil.jpg',
    });
    const svgRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/poster-validations',
      headers: {
        authorization: tokenFor('ESTUDIANTE'),
        'content-type': fakeSvgMultipart.contentType,
      },
      payload: fakeSvgMultipart.payload,
    });
    expect(svgRes.statusCode).toBe(400);

    // Rechazar > 5 MB -> 413 PAYLOAD_TOO_LARGE
    const oversizedMultipart = buildMultipartImagePayload({
      fileBuffer: Buffer.alloc(5 * 1024 * 1024 + 1, 0xff),
      mimeType: 'image/jpeg',
      filename: 'huge.jpg',
    });
    const tooLargeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/poster-validations',
      headers: {
        authorization: tokenFor('ESTUDIANTE'),
        'content-type': oversizedMultipart.contentType,
      },
      payload: oversizedMultipart.payload,
    });
    expect(tooLargeRes.statusCode).toBe(413);
    expect(tooLargeRes.json().code).toBe('PAYLOAD_TOO_LARGE');

    // Rechazar JSON no-multipart (400) y archivo vacío (400) en /poster-validations
    const jsonWrongType = await app.inject({
      method: 'POST',
      url: '/api/v1/events/poster-validations',
      headers: { authorization: tokenFor('ESTUDIANTE') },
      payload: { foo: 'bar' },
    });
    expect(jsonWrongType.statusCode).toBe(400);

    const emptyMultipart = buildMultipartImagePayload({
      fileBuffer: Buffer.alloc(0),
      mimeType: 'image/png',
      filename: 'empty.png',
    });
    const emptyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/poster-validations',
      headers: {
        authorization: tokenFor('ESTUDIANTE'),
        'content-type': emptyMultipart.contentType,
      },
      payload: emptyMultipart.payload,
    });
    expect(emptyRes.statusCode).toBe(400);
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

  it('POST /api/v1/events aplica publicación directa con PUBLICADOR || APROBADOR y deja en revisión al ADMINISTRADOR puro', async () => {
    const pubRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: tokenFor('DOCENTE', 'pub-1', ['PUBLICADOR']) },
      payload: validBody,
    });
    expect(pubRes.statusCode).toBe(201);
    expect(pubRes.json().status).toBe('PUBLICADO');

    const appRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: tokenFor('DOCENTE', 'app-1', ['APROBADOR']) },
      payload: { ...validBody, specificLocation: 'Sala B-202' },
    });
    expect(appRes.statusCode).toBe(201);
    expect(appRes.json().status).toBe('PUBLICADO');

    const pureAdminRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: tokenFor('ADMIN', 'adm-1', ['ADMINISTRADOR']) },
      payload: { ...validBody, specificLocation: 'Sala B-203' },
    });
    expect(pureAdminRes.statusCode).toBe(201);
    expect(pureAdminRes.json().status).toBe('PENDIENTE_APROBACION');

    const guestRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: tokenFor('INVITADO', 'guest-1', []) },
      payload: { ...validBody, specificLocation: 'Sala B-204' },
    });
    expect(guestRes.statusCode).toBe(403);
  });

  it('aísla BORRADOR únicamente al propietario y permite PENDIENTE_APROBACION a propietario, APROBADOR y ADMINISTRADOR', async () => {
    const draftId = '44444444-4444-4444-8444-444444444444';
    const pendingId = '55555555-5555-4555-8555-555555555555';
    events.events.set(draftId, buildEvent({ id: draftId, organizerId: 'owner-1', status: 'BORRADOR' }));
    events.events.set(pendingId, buildEvent({ id: pendingId, organizerId: 'owner-1', status: 'PENDIENTE_APROBACION' }));

    const ownerHeader = { authorization: tokenFor('ESTUDIANTE', 'owner-1', []) };
    const approverHeader = { authorization: tokenFor('DOCENTE', 'app-1', ['APROBADOR']) };
    const pureAdminHeader = { authorization: tokenFor('ADMIN', 'adm-1', ['ADMINISTRADOR']) };
    const publisherHeader = { authorization: tokenFor('DOCENTE', 'pub-1', ['PUBLICADOR']) };

    expect((await app.inject({ method: 'GET', url: `/api/v1/events/${draftId}`, headers: ownerHeader })).statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/events/${draftId}/calendar.ics`, headers: ownerHeader }))
        .statusCode,
    ).toBe(200);

    for (const intruderHeader of [approverHeader, pureAdminHeader, publisherHeader]) {
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/events/${draftId}`, headers: intruderHeader })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/events/${draftId}/calendar.ics`, headers: intruderHeader }))
          .statusCode,
      ).toBe(404);
    }

    for (const readerHeader of [ownerHeader, approverHeader, pureAdminHeader]) {
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/events/${pendingId}`, headers: readerHeader })).statusCode,
      ).toBe(200);
    }
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/events/${pendingId}`, headers: publisherHeader })).statusCode,
    ).toBe(404);
  });

  it('impide 403 mutaciones y duplicación por terceros aunque tengan APROBADOR o ADMINISTRADOR, y rechaza autorrechazo', async () => {
    events.events.set(
      EVENT_ID,
      buildEvent({
        organizerId: 'owner-1',
        status: 'PENDIENTE_APROBACION',
        startTime: new Date('2026-11-20T10:00:00.000Z'),
        endTime: new Date('2026-11-20T12:00:00.000Z'),
        originalEndTime: new Date('2026-11-20T12:00:00.000Z'),
      }),
    );

    const selfApprover = { authorization: tokenFor('DOCENTE', 'owner-1', ['APROBADOR']) };
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${EVENT_ID}/reject`,
          headers: selfApprover,
          payload: { reason: 'Auto rechazo que también debe bloquearse.' },
        })
      ).statusCode,
    ).toBe(403);

    const nonOwnerApprover = { authorization: tokenFor('MODERADOR', 'other-app', ['APROBADOR']) };
    const nonOwnerAdmin = {
      authorization: tokenFor('ADMIN', 'other-admin', ['PUBLICADOR', 'APROBADOR', 'ADMINISTRADOR']),
    };

    for (const headers of [nonOwnerApprover, nonOwnerAdmin]) {
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/v1/events/${EVENT_ID}`,
            headers,
            payload: { title: 'Cambio ajeno bloqueado' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${EVENT_ID}/extend`,
            headers,
            payload: { newEndTime: '2026-11-20T13:00:00.000Z' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${EVENT_ID}/relocate`,
            headers,
            payload: { buildingId: 'BLQ-B', specificLocation: 'B-202' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${EVENT_ID}/cancel`,
            headers,
            payload: { reason: 'Cancelación sin propiedad' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/events/${EVENT_ID}/duplicate`,
            headers,
            payload: {
              startTime: '2026-12-05T10:00:00.000Z',
              endTime: '2026-12-05T12:00:00.000Z',
            },
          })
        ).statusCode,
      ).toBe(403);
    }
  });

  it('cubre matriz completa de combinaciones de permisos sin herencia de roles (7 perfiles)', async () => {
    const startFuture = new Date('2026-12-12T10:00:00.000Z');
    const endFuture = new Date('2026-12-12T12:00:00.000Z');
    const draftId = '66666666-6666-4666-8666-666666666666';
    const pendingId = '77777777-7777-4777-8777-777777777777';
    const pubId = '88888888-8888-4888-8888-888888888888';

    events.events.set(draftId, buildEvent({ id: draftId, organizerId: 'owner-none', status: 'BORRADOR' }));
    events.events.set(
      pendingId,
      buildEvent({
        id: pendingId,
        organizerId: 'owner-none',
        status: 'PENDIENTE_APROBACION',
        startTime: startFuture,
        endTime: endFuture,
        originalEndTime: endFuture,
      }),
    );
    events.events.set(
      pubId,
      buildEvent({
        id: pubId,
        organizerId: 'owner-none',
        status: 'PUBLICADO',
        startTime: new Date('2026-12-13T10:00:00.000Z'),
        endTime: new Date('2026-12-13T12:00:00.000Z'),
        originalEndTime: new Date('2026-12-13T12:00:00.000Z'),
      }),
    );

    const profiles = [
      {
        name: 'PUBLICADOR puro',
        headers: { authorization: tokenFor('ESTUDIANTE', 'publisher-pure', ['PUBLICADOR']) },
        expectedCreateStatus: 'PUBLICADO',
        canReadDraft: false,
        canReadNonDraft: false,
        canApproveOther: false,
        canMutateOther: false,
      },
      {
        name: 'APROBADOR ajeno al evento',
        headers: { authorization: tokenFor('ESTUDIANTE', 'approver-other', ['APROBADOR']) },
        expectedCreateStatus: 'PUBLICADO',
        canReadDraft: false,
        canReadNonDraft: true,
        canApproveOther: true,
        canMutateOther: false,
      },
      {
        name: 'ADMINISTRADOR puro',
        headers: { authorization: tokenFor('ADMIN', 'admin-pure', ['ADMINISTRADOR']) },
        expectedCreateStatus: 'PENDIENTE_APROBACION',
        canReadDraft: false,
        canReadNonDraft: true,
        canApproveOther: false,
        canMutateOther: false,
      },
      {
        name: 'PUBLICADOR + ADMINISTRADOR sin APROBADOR',
        headers: { authorization: tokenFor('DOCENTE', 'pub-admin', ['PUBLICADOR', 'ADMINISTRADOR']) },
        expectedCreateStatus: 'PUBLICADO',
        canReadDraft: false,
        canReadNonDraft: true,
        canApproveOther: false,
        canMutateOther: false,
      },
      {
        name: 'ADMINISTRADOR + APROBADOR',
        headers: { authorization: tokenFor('ESTUDIANTE', 'admin-approver', ['ADMINISTRADOR', 'APROBADOR']) },
        expectedCreateStatus: 'PUBLICADO',
        canReadDraft: false,
        canReadNonDraft: true,
        canApproveOther: true,
        canMutateOther: false,
      },
      {
        name: 'PUBLICADOR + APROBADOR',
        headers: { authorization: tokenFor('DOCENTE', 'pub-approver', ['PUBLICADOR', 'APROBADOR']) },
        expectedCreateStatus: 'PUBLICADO',
        canReadDraft: false,
        canReadNonDraft: true,
        canApproveOther: true,
        canMutateOther: false,
      },
      {
        name: 'Las tres capacidades (PUBLICADOR + APROBADOR + ADMINISTRADOR)',
        headers: {
          authorization: tokenFor('DOCENTE', 'all-three-caps', ['PUBLICADOR', 'APROBADOR', 'ADMINISTRADOR']),
        },
        expectedCreateStatus: 'PUBLICADO',
        canReadDraft: false,
        canReadNonDraft: true,
        canApproveOther: true,
        canMutateOther: false,
      },
      {
        name: 'Propietario sin capacidades',
        headers: { authorization: tokenFor('ESTUDIANTE', 'owner-none', []) },
        expectedCreateStatus: 'PENDIENTE_APROBACION',
        canReadDraft: true,
        canReadNonDraft: true,
        canApproveOther: false,
        canMutateOther: true,
      },
      {
        name: 'Tercero sin capacidades',
        headers: { authorization: tokenFor('DOCENTE', 'outsider-none', []) },
        expectedCreateStatus: 'PENDIENTE_APROBACION',
        canReadDraft: false,
        canReadNonDraft: false,
        canApproveOther: false,
        canMutateOther: false,
      },
      {
        name: 'Propietario con APROBADOR',
        headers: { authorization: tokenFor('ESTUDIANTE', 'owner-approver', ['APROBADOR']) },
        expectedCreateStatus: 'PUBLICADO',
        canReadDraft: false,
        canReadNonDraft: true,
        canApproveOther: true,
        canMutateOther: false,
      },
    ];

    const relocateId = '9a9a9a9a-9a9a-4a9a-8a9a-9a9a9a9a9a9a';
    events.events.set(
      relocateId,
      buildEvent({
        id: relocateId,
        organizerId: 'owner-none',
        status: 'PUBLICADO',
        startTime: new Date('2026-12-14T10:00:00.000Z'),
        endTime: new Date('2026-12-14T12:00:00.000Z'),
        originalEndTime: new Date('2026-12-14T12:00:00.000Z'),
      }),
    );

    for (const [idx, p] of profiles.entries()) {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: p.headers,
        payload: { ...validBody, specificLocation: `Sala Matrix-${idx}` },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().status).toBe(p.expectedCreateStatus);

      expect((await app.inject({ method: 'GET', url: `/api/v1/events/${draftId}`, headers: p.headers })).statusCode).toBe(
        p.canReadDraft ? 200 : 404,
      );
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/events/${pendingId}`, headers: p.headers })).statusCode,
      ).toBe(p.canReadNonDraft ? 200 : 404);
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/v1/events/${pubId}`,
            headers: p.headers,
            payload: { title: `Intento ${idx}` },
          })
        ).statusCode,
      ).toBe(p.canMutateOther ? 200 : 403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${relocateId}/relocate`,
            headers: p.headers,
            payload: { buildingId: 'BLQ-C', specificLocation: `C-30${idx}` },
          })
        ).statusCode,
      ).toBe(p.canMutateOther ? 200 : 403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/events/${pubId}/duplicate`,
            headers: p.headers,
            payload: { startTime: '2026-12-22T10:00:00.000Z', endTime: '2026-12-22T12:00:00.000Z' },
          })
        ).statusCode,
      ).toBe(p.canMutateOther ? 201 : 403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${pendingId}/reject`,
            headers: p.headers,
            payload: { reason: 'Motivo de rechazo válido por longitud' },
          })
        ).statusCode,
      ).toBe(p.canApproveOther ? 200 : 403);

      // Reset pendingId and relocateId so subsequent profiles execute cleanly under identical initial state.
      events.events.set(
        pendingId,
        buildEvent({
          id: pendingId,
          organizerId: 'owner-none',
          status: 'PENDIENTE_APROBACION',
          startTime: startFuture,
          endTime: endFuture,
          originalEndTime: endFuture,
        }),
      );
      events.events.set(
        relocateId,
        buildEvent({
          id: relocateId,
          organizerId: 'owner-none',
          status: 'PUBLICADO',
          startTime: new Date('2026-12-14T10:00:00.000Z'),
          endTime: new Date('2026-12-14T12:00:00.000Z'),
          originalEndTime: new Date('2026-12-14T12:00:00.000Z'),
        }),
      );
    }

    // Cancelación exclusiva del propietario (ninguna capacidad de tercero permite cancelar)
    const cancelTargetId = '9b9b9b9b-9b9b-4b9b-8b9b-9b9b9b9b9b9b';
    events.events.set(cancelTargetId, buildEvent({ id: cancelTargetId, organizerId: 'owner-none', status: 'PUBLICADO' }));
    for (const p of profiles.filter((x) => !x.canMutateOther)) {
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${cancelTargetId}/cancel`,
            headers: p.headers,
            payload: { reason: 'Sin propiedad sobre evento' },
          })
        ).statusCode,
      ).toBe(403);
    }
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${cancelTargetId}/cancel`,
          headers: { authorization: tokenFor('ESTUDIANTE', 'owner-none', []) },
          payload: { reason: 'Cancelado por el propietario' },
        })
      ).statusCode,
    ).toBe(200);

    // Propietario con APROBADOR o con las tres capacidades no puede autoaprobarse ni autorrechazarse su propio evento
    const ownAppId = '99999999-9999-4999-8999-999999999999';
    for (const selfCapHeader of [
      { authorization: tokenFor('ESTUDIANTE', 'owner-approver', ['APROBADOR']) },
      { authorization: tokenFor('DOCENTE', 'owner-approver', ['PUBLICADOR', 'APROBADOR', 'ADMINISTRADOR']) },
    ]) {
      events.events.set(ownAppId, buildEvent({ id: ownAppId, organizerId: 'owner-approver', status: 'PENDIENTE_APROBACION' }));
      expect((await app.inject({ method: 'PATCH', url: `/api/v1/events/${ownAppId}/approve`, headers: selfCapHeader })).statusCode).toBe(
        403,
      );
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${ownAppId}/reject`,
            headers: selfCapHeader,
            payload: { reason: 'Intento de autorrechazo sobre evento propio' },
          })
        ).statusCode,
      ).toBe(403);
    }
  });

  it('cubre lectura, radar, calendario, OpenGraph genérico D-09, duplicación y mutaciones para todos los estados vigentes', async () => {
    const allStatuses = [
      'BORRADOR',
      'PENDIENTE_APROBACION',
      'RECHAZADO',
      'CANCELADO',
      'ARCHIVADO',
      'PUBLICADO',
    ] as const;

    const ownerHeader = { authorization: tokenFor('ESTUDIANTE', 'owner-states', []) };
    const approverHeader = { authorization: tokenFor('DOCENTE', 'app-states', ['APROBADOR']) };
    const adminHeader = { authorization: tokenFor('ADMIN', 'adm-states', ['ADMINISTRADOR']) };
    const pubAdminHeader = { authorization: tokenFor('DOCENTE', 'pa-states', ['PUBLICADOR', 'ADMINISTRADOR']) };
    const publisherHeader = { authorization: tokenFor('DOCENTE', 'pub-states', ['PUBLICADOR']) };

    const idsByStatus = new Map<string, string>();
    for (const [idx, status] of allStatuses.entries()) {
      const id = `a000000${idx}-0000-4000-8000-00000000000${idx}`;
      idsByStatus.set(status, id);
      events.events.set(
        id,
        buildEvent({
          id,
          title: `Secreto-${status}`,
          description: `Descripcion-${status}`,
          organizerId: 'owner-states',
          specificLocation: `Privado-${status}`,
          status,
        }),
      );
    }

    // Radar nunca filtra ni expone estados no publicados
    const radarRes = await app.inject({ method: 'GET', url: '/api/v1/events/radar', headers: ownerHeader });
    expect(radarRes.statusCode).toBe(200);
    const radarStatuses = (radarRes.json() as Array<{ status: string }>).map((e) => e.status);
    expect(radarStatuses.every((s) => s === 'PUBLICADO')).toBe(true);
    expect(radarRes.body).not.toContain('Secreto-BORRADOR');
    expect(radarRes.body).not.toContain('Secreto-PENDIENTE_APROBACION');
    expect(radarRes.body).not.toContain('Secreto-RECHAZADO');
    expect(radarRes.body).not.toContain('Secreto-CANCELADO');
    expect(radarRes.body).not.toContain('Secreto-ARCHIVADO');

    // Estado retirado rechazado en filtros de consulta
    const legacyFilterRes = await app.inject({
      method: 'GET',
      url: '/api/v1/events/organizer/my-events?status=REUBICACION_LOGISTICA_PENDIENTE',
      headers: ownerHeader,
    });
    expect(legacyFilterRes.statusCode).toBe(400);

    for (const status of allStatuses) {
      const id = idsByStatus.get(status)!;

      // OpenGraph SIEMPRE genérico (D-09) para cualquier estado sin revelar existencia ni campos
      const og = await app.inject({ method: 'GET', url: `/api/v1/events/${id}/opengraph` });
      expect(og.statusCode).toBe(200);
      expect(og.json()).toEqual({
        ogTitle: 'ECI MyCampus — Actividad de la comunidad',
        ogDescription:
          'Inicia sesión con tu cuenta institucional de la Escuela Colombiana de Ingeniería para ver los detalles de esta actividad.',
        ogType: 'website',
        ogUrl: `https://mycampus.example.edu/eventos/${id}`,
        ogImage: 'https://mycampus.example.edu/assets/default-event.png',
        ogSiteName: 'ECI MyCampus',
      });
      expect(og.body).not.toContain(`Secreto-${status}`);
      expect(og.body).not.toContain(`Privado-${status}`);

      // Propietario lee su evento y calendario en cualquier estado
      expect((await app.inject({ method: 'GET', url: `/api/v1/events/${id}`, headers: ownerHeader })).statusCode).toBe(200);
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/events/${id}/calendar.ics`, headers: ownerHeader })).statusCode,
      ).toBe(200);

      if (status === 'BORRADOR') {
        for (const h of [approverHeader, adminHeader, pubAdminHeader, publisherHeader]) {
          expect((await app.inject({ method: 'GET', url: `/api/v1/events/${id}`, headers: h })).statusCode).toBe(404);
          expect(
            (await app.inject({ method: 'GET', url: `/api/v1/events/${id}/calendar.ics`, headers: h })).statusCode,
          ).toBe(404);
          expect(
            (
              await app.inject({
                method: 'POST',
                url: `/api/v1/events/${id}/duplicate`,
                headers: h,
                payload: { startTime: '2026-12-20T10:00:00.000Z', endTime: '2026-12-20T12:00:00.000Z' },
              })
            ).statusCode,
          ).toBe(404);
        }
      } else if (status !== 'PUBLICADO') {
        for (const h of [approverHeader, adminHeader, pubAdminHeader]) {
          expect((await app.inject({ method: 'GET', url: `/api/v1/events/${id}`, headers: h })).statusCode).toBe(200);
          expect(
            (await app.inject({ method: 'GET', url: `/api/v1/events/${id}/calendar.ics`, headers: h })).statusCode,
          ).toBe(200);
          expect(
            (
              await app.inject({
                method: 'POST',
                url: `/api/v1/events/${id}/duplicate`,
                headers: h,
                payload: { startTime: '2026-12-20T10:00:00.000Z', endTime: '2026-12-20T12:00:00.000Z' },
              })
            ).statusCode,
          ).toBe(403);
          expect(
            (
              await app.inject({
                method: 'PATCH',
                url: `/api/v1/events/${id}/cancel`,
                headers: h,
                payload: { reason: 'Sin propiedad' },
              })
            ).statusCode,
          ).toBe(403);
        }
        expect((await app.inject({ method: 'GET', url: `/api/v1/events/${id}`, headers: publisherHeader })).statusCode).toBe(
          404,
        );
        expect(
          (await app.inject({ method: 'GET', url: `/api/v1/events/${id}/calendar.ics`, headers: publisherHeader })).statusCode,
        ).toBe(404);
      }

      // El propietario sí puede duplicar su evento en todos los estados existentes
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/events/${id}/duplicate`,
            headers: ownerHeader,
            payload: { startTime: '2026-12-21T10:00:00.000Z', endTime: '2026-12-21T12:00:00.000Z' },
          })
        ).statusCode,
      ).toBe(201);
    }

    // Estados terminales o ya procesados rechazan approve/reject en /events/:id con 422 para APROBADOR
    for (const nonPendStatus of ['RECHAZADO', 'CANCELADO', 'ARCHIVADO', 'PUBLICADO']) {
      const id = idsByStatus.get(nonPendStatus)!;
      expect(
        (await app.inject({ method: 'PATCH', url: `/api/v1/events/${id}/approve`, headers: approverHeader })).statusCode,
      ).toBe(422);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${id}/reject`,
            headers: approverHeader,
            payload: { reason: 'Intento de rechazo sobre estado terminal o ya procesado.' },
          })
        ).statusCode,
      ).toBe(422);
    }

    // BORRADOR permanece oculto (404) también en approve/reject para APROBADOR ajeno
    const draftOnlyId = idsByStatus.get('BORRADOR')!;
    expect(
      (await app.inject({ method: 'PATCH', url: `/api/v1/events/${draftOnlyId}/approve`, headers: approverHeader }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${draftOnlyId}/reject`,
          headers: approverHeader,
          payload: { reason: 'Intento de rechazo sobre borrador ajeno.' },
        })
      ).statusCode,
    ).toBe(404);

    // PENDIENTE_APROBACION en /events/:id/reject exige APROBADOR (403 para ADMINISTRADOR puro o PUBLICADOR)
    const pendingIdState = idsByStatus.get('PENDIENTE_APROBACION')!;
    for (const noApprover of [ownerHeader, adminHeader, pubAdminHeader, publisherHeader]) {
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${pendingIdState}/reject`,
            headers: noApprover,
            payload: { reason: 'Rechazo sin capacidad APROBADOR debe fallar 403.' },
          })
        ).statusCode,
      ).toBe(403);
    }
  });

  it('PR-2.1 HTTP: cumple extensión +2h/+2h01m, edificio inactivo, traslape, reportes (3 -> PUBLICADO + alerta), aforo 409, D-03 en PATCH y duplicación BORRADOR', async () => {
    const plainToken = tokenFor('ESTUDIANTE', 'owner-pr21', []);
    const pubToken = tokenFor('DOCENTE', 'pub-pr21', ['PUBLICADOR']);
    const approverToken = tokenFor('DOCENTE', 'app-pr21', ['APROBADOR']);

    // 1. Extensión exacta +2h (200) vs +2h01m (422) vs traslape (422) vs edificio inactivo (422)
    const extId = 'e1000001-0000-4000-8000-000000000001';
    const baseStart = new Date('2026-11-12T14:00:00.000Z');
    const baseEnd = new Date('2026-11-12T16:00:00.000Z');
    events.events.set(
      extId,
      buildEvent({
        id: extId,
        organizerId: 'owner-pr21',
        status: 'PUBLICADO',
        buildingId: 'BLQ-A',
        specificLocation: 'Salón 101',
        startTime: baseStart,
        endTime: baseEnd,
        originalEndTime: baseEnd,
      }),
    );

    const extOk = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${extId}/extend`,
      headers: { authorization: plainToken },
      payload: { newEndTime: '2026-11-12T18:00:00.000Z' },
    });
    expect(extOk.statusCode).toBe(200);
    expect(extOk.json().originalEndTime).toBe(baseEnd.toISOString());

    const extTooLong = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${extId}/extend`,
      headers: { authorization: plainToken },
      payload: { newEndTime: '2026-11-12T18:01:00.000Z' },
    });
    expect(extTooLong.statusCode).toBe(422);

    const overlapOther = 'e1000002-0000-4000-8000-000000000002';
    events.events.set(
      overlapOther,
      buildEvent({
        id: overlapOther,
        organizerId: 'other-org',
        status: 'PUBLICADO',
        buildingId: 'BLQ-A',
        specificLocation: 'Salón 101',
        startTime: new Date('2026-11-12T19:00:00.000Z'),
        endTime: new Date('2026-11-12T20:00:00.000Z'),
        originalEndTime: new Date('2026-11-12T20:00:00.000Z'),
      }),
    );
    const conflictExt = 'e1000003-0000-4000-8000-000000000003';
    events.events.set(
      conflictExt,
      buildEvent({
        id: conflictExt,
        organizerId: 'owner-pr21',
        status: 'PUBLICADO',
        buildingId: 'BLQ-A',
        specificLocation: 'Salón 101',
        startTime: new Date('2026-11-12T18:10:00.000Z'),
        endTime: new Date('2026-11-12T18:50:00.000Z'),
        originalEndTime: new Date('2026-11-12T18:50:00.000Z'),
      }),
    );
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${conflictExt}/extend`,
          headers: { authorization: plainToken },
          payload: { newEndTime: '2026-11-12T19:30:00.000Z' },
        })
      ).statusCode,
    ).toBe(422);

    events.buildings.set('BLQ-B', false);
    const inactiveBldgEvt = 'e1000004-0000-4000-8000-000000000004';
    events.events.set(
      inactiveBldgEvt,
      buildEvent({ id: inactiveBldgEvt, organizerId: 'owner-pr21', status: 'PUBLICADO', buildingId: 'BLQ-B' }),
    );
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${inactiveBldgEvt}/extend`,
          headers: { authorization: plainToken },
          payload: { newEndTime: '2026-11-10T18:00:00.000Z' },
        })
      ).statusCode,
    ).toBe(422);

    // 2. Tres reportes distintos mantienen PUBLICADO + alertan APROBADOR; OTRO corto da 400
    events.approverIds.push('app-pr21');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${extId}/reports`,
          headers: { authorization: tokenFor('ESTUDIANTE', 'rep-bad') },
          payload: { reason: 'OTRO', description: 'Corto' },
        })
      ).statusCode,
    ).toBe(400);

    for (const [idx, uid] of ['rep-h1', 'rep-h2', 'rep-h3'].entries()) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/events/${extId}/reports`,
            headers: { authorization: tokenFor('ESTUDIANTE', uid) },
            payload:
              idx === 2
                ? { reason: 'OTRO', description: 'Descripción válida de al menos diez caracteres' }
                : { reason: 'SUPLANTACION' },
          })
        ).statusCode,
      ).toBe(201);
    }
    const afterReports = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${extId}`,
      headers: { authorization: approverToken },
    });
    expect(afterReports.json().status).toBe('PUBLICADO');
    expect(notifications.notifications).toHaveLength(1);
    expect(notifications.notifications[0]?.type).toBe('ALERTA_PRIORITARIA');
    expect(notifications.notifications[0]?.userId).toBe('app-pr21');

    // 4.º reporte HTTP no vuelve a generar alerta para el mismo cruce
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${extId}/reports`,
          headers: { authorization: tokenFor('ESTUDIANTE', 'rep-h4') },
          payload: { reason: 'SPAM_O_DUPLICADO' },
        })
      ).statusCode,
    ).toBe(201);
    expect(notifications.notifications).toHaveLength(1);

    // 3. PATCH /:id reduce cupo < confirmados (409) y aplica D-03 según capacidades
    const d03Id = 'e1000005-0000-4000-8000-000000000005';
    events.events.set(
      d03Id,
      buildEvent({ id: d03Id, organizerId: 'owner-pr21', status: 'PUBLICADO', maxCapacity: 10, availableCapacity: 8 }),
    );
    registrations.seedConfirmed(d03Id, 'inscrito-1');
    registrations.seedConfirmed(d03Id, 'inscrito-2');

    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${d03Id}`,
          headers: { authorization: plainToken },
          payload: { maxCapacity: 1 },
        })
      ).statusCode,
    ).toBe(409);

    const patchD03 = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${d03Id}`,
      headers: { authorization: plainToken },
      payload: { maxCapacity: 5, buildingId: 'BLQ-C', specificLocation: 'Sala C-101' },
    });
    expect(patchD03.statusCode).toBe(200);
    expect(patchD03.json().status).toBe('PENDIENTE_APROBACION');
    expect(patchD03.json().availableCapacity).toBe(3);

    const pubPatchId = 'e1000006-0000-4000-8000-000000000006';
    events.events.set(pubPatchId, buildEvent({ id: pubPatchId, organizerId: 'pub-pr21', status: 'PUBLICADO' }));
    const pubPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${pubPatchId}`,
      headers: { authorization: pubToken },
      payload: { startTime: '2026-11-25T10:00:00.000Z', endTime: '2026-11-25T12:00:00.000Z' },
    });
    expect(pubPatch.statusCode).toBe(200);
    expect(pubPatch.json().status).toBe('PUBLICADO');

    // 4. Duplicate valida fechas futuras (422) y edificio activo (422)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${d03Id}/duplicate`,
          headers: { authorization: plainToken },
          payload: { startTime: NOW.toISOString(), endTime: '2026-12-20T12:00:00.000Z' },
        })
      ).statusCode,
    ).toBe(422);

    const dupInactId = 'e1000007-0000-4000-8000-000000000007';
    events.events.set(dupInactId, buildEvent({ id: dupInactId, organizerId: 'owner-pr21', buildingId: 'BLQ-B' }));
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${dupInactId}/duplicate`,
          headers: { authorization: plainToken },
          payload: { startTime: '2026-12-20T10:00:00.000Z', endTime: '2026-12-20T12:00:00.000Z' },
        })
      ).statusCode,
    ).toBe(422);
  });

  it('PATCH /:id/approve rechaza con 400 propuestas cuyo startTime <= now()', async () => {
    const exactId = '22222222-2222-4222-8222-222222222201';
    const pastId = '22222222-2222-4222-8222-222222222202';
    events.events.set(
      exactId,
      buildEvent({
        id: exactId,
        status: 'PENDIENTE_APROBACION',
        organizerId: 'owner-1',
        startTime: new Date(NOW.getTime()),
        endTime: new Date(NOW.getTime() + 7_200_000),
      }),
    );
    events.events.set(
      pastId,
      buildEvent({
        id: pastId,
        status: 'PENDIENTE_APROBACION',
        organizerId: 'owner-1',
        startTime: new Date(NOW.getTime() - 60_000),
        endTime: new Date(NOW.getTime() + 7_200_000),
      }),
    );

    const approverToken = tokenFor('DOCENTE', 'mod-pr22', ['APROBADOR']);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${exactId}/approve`,
          headers: { authorization: approverToken },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${pastId}/approve`,
          headers: { authorization: approverToken },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('POST /:id/register aplica el flujo unificado (422 en LIBRE, 403 en EXCLUSIVO_FACULTAD ajena, 201 misma facultad)', async () => {
    const freeId = '33333333-3333-4333-8333-333333333301';
    const facId = '33333333-3333-4333-8333-333333333302';
    events.events.set(
      freeId,
      buildEvent({ id: freeId, accessType: 'LIBRE', requiresRegistration: false, maxCapacity: null }),
    );
    events.events.set(
      facId,
      buildEvent({
        id: facId,
        accessType: 'EXCLUSIVO_FACULTAD',
        requiresRegistration: true,
        facultyId: 'fac-sistemas',
        maxCapacity: 5,
        availableCapacity: 5,
      }),
    );

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${freeId}/register`,
          headers: { authorization: tokenFor('ESTUDIANTE', 'student-free') },
        })
      ).statusCode,
    ).toBe(422);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${facId}/register`,
          headers: { authorization: tokenFor('ESTUDIANTE', 'student-civil', undefined, 'fac-civil') },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${facId}/register`,
          headers: { authorization: tokenFor('ESTUDIANTE', 'student-sys', undefined, 'fac-sistemas') },
        })
      ).statusCode,
    ).toBe(201);
  });

  it('usa ICalendarGenerator inyectado por DI al exportar .ics', async () => {
    events.events.set(EVENT_ID, buildEvent());
    const customGenerator = {
      generateIcs: vi.fn().mockReturnValue('BEGIN:VCALENDAR\r\nSUMMARY:CustomDI\r\nEND:VCALENDAR\r\n'),
    };
    const customApp = await buildApp(config, () => ({
      modules: [eventsHttpModule(service, config.publicWebUrl, customGenerator)],
      dispose: async () => {},
    }));

    try {
      const res = await customApp.inject({
        method: 'GET',
        url: `/api/v1/events/${EVENT_ID}/calendar.ics`,
        headers: { authorization: tokenFor('ESTUDIANTE') },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/calendar');
      expect(res.body).toContain('SUMMARY:CustomDI');
      expect(customGenerator.generateIcs).toHaveBeenCalledTimes(1);
    } finally {
      await customApp.close();
    }
  });

  it('MC-RN-045 / MC-RN-054 HTTP - PATCH /api/v1/events/:id con submit=true reenvía RECHAZADO y BORRADOR conservando el UUID', async () => {
    const ownerToken = tokenFor('ESTUDIANTE', 'owner-resubmit', []);
    const pubToken = tokenFor('DOCENTE', 'pub-resubmit', ['PUBLICADOR']);
    const rejectedId = 'e3000001-0000-4000-8000-000000000001';
    const draftId = 'e3000001-0000-4000-8000-000000000002';

    events.events.set(
      rejectedId,
      buildEvent({
        id: rejectedId,
        organizerId: 'owner-resubmit',
        status: 'RECHAZADO',
        rejectionReason: 'Falta detalle logístico del salón',
        startTime: new Date('2026-11-18T14:00:00.000Z'),
        endTime: new Date('2026-11-18T16:00:00.000Z'),
      }),
    );
    events.events.set(
      draftId,
      buildEvent({
        id: draftId,
        organizerId: 'pub-resubmit',
        status: 'BORRADOR',
        startTime: new Date('2026-11-19T14:00:00.000Z'),
        endTime: new Date('2026-11-19T16:00:00.000Z'),
      }),
    );

    const resubmitRejectedRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${rejectedId}`,
      headers: { authorization: ownerToken },
      payload: {
        specificLocation: 'Auditorio B-204',
        submit: true,
      },
    });
    expect(resubmitRejectedRes.statusCode).toBe(200);
    expect(resubmitRejectedRes.json()).toMatchObject({
      id: rejectedId,
      status: 'PENDIENTE_APROBACION',
      specificLocation: 'Auditorio B-204',
      rejectionReason: null,
    });

    const submitDraftRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${draftId}`,
      headers: { authorization: pubToken },
      payload: { submit: true },
    });
    expect(submitDraftRes.statusCode).toBe(200);
    expect(submitDraftRes.json()).toMatchObject({
      id: draftId,
      status: 'PUBLICADO',
    });

    const resubmitPublishedRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${draftId}`,
      headers: { authorization: pubToken },
      payload: { submit: true },
    });
    expect(resubmitPublishedRes.statusCode).toBe(422);
  });

  it('rutas inexistentes responden 404 con el formato estándar', async () => {
    // Act
    const res = await app.inject({ method: 'GET', url: '/api/v1/nada' });
    // Assert
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ status: 404, error: 'Not Found' });
  });
});

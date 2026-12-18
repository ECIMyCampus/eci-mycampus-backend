import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import type { AppConfig } from '../../../src/config/env';
import { radarHttpModule } from '../../../src/modules/radar/module';
import { RadarServiceImpl } from '../../../src/modules/radar/services/impl/radar.service.impl';
import { buildRadarEvent, InMemoryRadarRepository } from '../support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Radar API (Endpoints, Multi-criteria, and Map Pins)', () => {
  let app: FastifyInstance;
  let repository: InMemoryRadarRepository;

  const tokenFor = (role: string, id = 'user-1', permissions?: string[]) =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@escuelaing.edu.co`,
      fullName: 'Test User',
      role,
      ...(permissions !== undefined ? { permissions } : {}),
    })}`;

  beforeEach(async () => {
    repository = new InMemoryRadarRepository();
    const service = new RadarServiceImpl(repository);

    app = await buildApp(config, () => ({
      modules: [radarHttpModule({ radarService: service })],
      dispose: async () => {},
    }));

    repository.events = [
      buildRadarEvent({
        id: '11111111-1111-4111-8111-111111111111',
        title: 'Taller de Robótica Avanzada',
        description: 'Construcción de robots móviles autónomos',
        category: 'ACADEMICO',
        organizerName: 'Semillero Robótica',
        modality: 'PRESENCIAL',
        price: '0.00',
        isFeatured: true,
        temporalStatus: 'EN_CURSO',
        isLive: true,
        tags: ['robotica', 'hardware', 'arduino'],
      }),
      buildRadarEvent({
        id: '22222222-2222-4222-8222-222222222222',
        title: 'Torneo E-Sports ECI',
        description: 'Competencia interuniversitaria',
        category: 'ESTUDIANTIL',
        organizerName: 'Capítulo ACM',
        modality: 'VIRTUAL',
        price: '15000.00',
        isFeatured: false,
        temporalStatus: 'PROXIMO',
        isLive: false,
        tags: ['videojuegos', 'esports'],
      }),
    ];

    repository.mapPins = [
      {
        buildingId: 'BLQ-A',
        buildingName: 'Bloque A',
        latitude: 4.782,
        longitude: -74.043,
        totalEvents: 1,
        hasLiveEvents: true,
        events: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            title: 'Taller de Robótica Avanzada',
            category: 'ACADEMICO',
            specificLocation: 'A-201',
            startTime: '2026-11-20T10:00:00Z',
            endTime: '2026-11-20T12:00:00Z',
            temporalStatus: 'EN_CURSO',
            isLive: true,
          },
        ],
      },
    ];
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('GET /api/v1/radar and /featured reject unauthenticated or invalid JWT access (401)', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/v1/radar' })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/radar',
          headers: { authorization: 'Bearer token.invalido' },
        })
      ).statusCode,
    ).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/v1/radar/featured' })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/radar/featured',
          headers: { authorization: 'Bearer token.invalido' },
        })
      ).statusCode,
    ).toBe(401);
  });

  it('GET /api/v1/radar returns 200 with valid JWT', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/radar',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toHaveLength(2);
    expect(body.pagination.total).toBe(2);
    expect(body.activeEventsCount).toBe(1);
    expect(body.upcomingEventsCount).toBe(1);
  });

  it('GET /api/v1/radar with authenticated token incorporates actor identity', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/radar',
      headers: { authorization: tokenFor('ESTUDIANTE', 'student-xyz') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toBeDefined();
  });

  it('RF-BUS-01: Free multi-criteria search filters by keyword (?search= and ?q= alias)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/radar?search=robotica',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].title).toContain('Robótica');

    const byQAlias = await app.inject({
      method: 'GET',
      url: '/api/v1/radar?q=robotica',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(byQAlias.statusCode).toBe(200);
    expect(byQAlias.json().data).toHaveLength(1);
    expect(byQAlias.json().data[0].title).toContain('Robótica');
  });

  it('RF-BUS-02: Combined filters by modality and fee status', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/radar?modality=VIRTUAL&isFree=false',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].title).toContain('Torneo E-Sports');
  });

  it('RF-RAD-01, RF-RAD-05: activeOnly filter returns only live ongoing events (pulsing indicator)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/radar?activeOnly=true',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].isLive).toBe(true);
    expect(body.data[0].temporalStatus).toBe('EN_CURSO');
  });

  it('RF-RAD-04: GET /api/v1/radar/featured returns flagship events showcase with valid session', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/radar/featured',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveLength(1);
    expect(body[0].isFeatured).toBe(true);
    expect(body[0].title).toBe('Taller de Robótica Avanzada');
  });

  it('RF-MAP-02: GET /api/v1/radar/map/pins filters events without session, rejects invalid Bearer, and includes them with valid JWT', async () => {
    const guestRes = await app.inject({ method: 'GET', url: '/api/v1/radar/map/pins' });
    expect(guestRes.statusCode).toBe(200);
    expect(guestRes.json()).toEqual([
      {
        buildingId: 'BLQ-A',
        buildingName: 'Bloque A',
        latitude: 4.782,
        longitude: -74.043,
        totalEvents: 0,
        hasLiveEvents: false,
        events: [],
      },
    ]);

    const badJwtRes = await app.inject({
      method: 'GET',
      url: '/api/v1/radar/map/pins',
      headers: { authorization: 'Bearer invalido' },
    });
    expect(badJwtRes.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/radar/map/pins',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(res.statusCode).toBe(200);
    const pins = res.json();
    expect(pins).toHaveLength(1);
    expect(pins[0].buildingId).toBe('BLQ-A');
    expect(pins[0].hasLiveEvents).toBe(true);
    expect(pins[0].events).toHaveLength(1);
  });

  it('RF-MAP-03: GET /api/v1/radar/map/pins/:buildingId filters events without session, rejects invalid Bearer, and keeps authenticated details', async () => {
    const guestRes = await app.inject({ method: 'GET', url: '/api/v1/radar/map/pins/BLQ-A' });
    expect(guestRes.statusCode).toBe(200);
    expect(guestRes.json()).toEqual({
      buildingId: 'BLQ-A',
      buildingName: 'Bloque A',
      latitude: 4.782,
      longitude: -74.043,
      totalEvents: 0,
      hasLiveEvents: false,
      events: [],
    });

    const badJwtRes = await app.inject({
      method: 'GET',
      url: '/api/v1/radar/map/pins/BLQ-A',
      headers: { authorization: 'Bearer invalido' },
    });
    expect(badJwtRes.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/radar/map/pins/BLQ-A',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(res.statusCode).toBe(200);
    const pin = res.json();
    expect(pin.buildingName).toBe('Bloque A');
    expect(pin.events).toHaveLength(1);
  });

  it('returns deterministic pagination metadata and ordered slices for page and limit queries', async () => {
    const pageDefault = await app.inject({
      method: 'GET',
      url: '/api/v1/radar?page=1&limit=10',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(pageDefault.statusCode).toBe(200);
    expect(pageDefault.json()).toMatchObject({
      pagination: { page: 1, limit: 10, total: 2, totalPages: 1 },
      activeEventsCount: 1,
      upcomingEventsCount: 1,
    });
    expect(pageDefault.json().data.map((e: { id: string }) => e.id)).toEqual([
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ]);

    const page1 = await app.inject({
      method: 'GET',
      url: '/api/v1/radar?page=1&limit=1',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    const page2 = await app.inject({
      method: 'GET',
      url: '/api/v1/radar?page=2&limit=1',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    expect(page1.statusCode).toBe(200);
    expect(page2.statusCode).toBe(200);
    expect(page1.json().pagination).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2 });
    expect(page2.json().pagination).toEqual({ page: 2, limit: 1, total: 2, totalPages: 2 });
    expect(page1.json().data.map((e: { id: string }) => e.id)).toEqual([
      '11111111-1111-4111-8111-111111111111',
    ]);
    expect(page2.json().data.map((e: { id: string }) => e.id)).toEqual([
      '22222222-2222-4222-8222-222222222222',
    ]);
  });

  it('never exposes BORRADOR, PENDIENTE_APROBACION, RECHAZADO, or CANCELADO events in /radar or /featured (even to APROBADOR/ADMINISTRADOR)', async () => {
    for (const status of ['BORRADOR', 'PENDIENTE_APROBACION', 'RECHAZADO', 'CANCELADO']) {
      repository.events.push(
        buildRadarEvent({
          id: `hidden-${status}`,
          title: `Oculto ${status}`,
          status,
          isFeatured: true,
          temporalStatus: 'EN_CURSO',
          isLive: true,
        }),
      );
    }

    for (const headers of [
      { authorization: tokenFor('ESTUDIANTE', 'est-radar', []) },
      { authorization: tokenFor('DOCENTE', 'app-radar', ['APROBADOR']) },
      { authorization: tokenFor('ADMIN', 'adm-radar', ['ADMINISTRADOR']) },
    ]) {
      const feedRes = await app.inject({ method: 'GET', url: '/api/v1/radar', headers });
      expect(feedRes.statusCode).toBe(200);
      expect(feedRes.json().data).toHaveLength(2);
      expect(feedRes.json().activeEventsCount).toBe(1);
      expect(feedRes.json().upcomingEventsCount).toBe(1);
      expect(feedRes.body).not.toContain('Oculto ');

      const featuredRes = await app.inject({ method: 'GET', url: '/api/v1/radar/featured', headers });
      expect(featuredRes.statusCode).toBe(200);
      expect(featuredRes.json()).toHaveLength(1);
      expect(featuredRes.body).not.toContain('Oculto ');
    }
  });
});

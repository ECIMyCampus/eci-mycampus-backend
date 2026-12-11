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

describe('Radar API (Endpoints, Multi-criterio y Pines Cartográficos)', () => {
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

  it('GET /api/v1/radar y /featured rechazan acceso sin sesión o con JWT inválido (401)', async () => {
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

  it('GET /api/v1/radar responde 200 con JWT válido', async () => {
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

  it('GET /api/v1/radar con token autenticado incorpora identidad del actor', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/radar',
      headers: { authorization: tokenFor('ESTUDIANTE', 'student-xyz') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toBeDefined();
  });

  it('RF-BUS-01: Búsqueda libre multi-criterio filtra por palabra clave (?search= y alias ?q=)', async () => {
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

  it('RF-BUS-02: Filtros combinados por modalidad y gratuidad', async () => {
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

  it('RF-RAD-01, RF-RAD-05: Filtro activeOnly retorna solo eventos en curso (indicador pulsante)', async () => {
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

  it('RF-RAD-04: GET /api/v1/radar/featured retorna vitrina de eventos insignia con sesión válida', async () => {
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

  it('RF-MAP-02: GET /api/v1/radar/map/pins filtra eventos sin sesión, rechaza Bearer inválido y los incluye con JWT válido', async () => {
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

  it('RF-MAP-03: GET /api/v1/radar/map/pins/:buildingId filtra eventos sin sesión, rechaza Bearer inválido y mantiene detalle autenticado', async () => {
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

  it('RNF-REN-01: El tiempo de respuesta es menor a 200ms', async () => {
    const start = performance.now();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/radar?page=1&limit=10',
      headers: { authorization: tokenFor('ESTUDIANTE') },
    });
    const duration = performance.now() - start;
    expect(res.statusCode).toBe(200);
    expect(duration).toBeLessThan(200);
  });

  it('nunca expone eventos en BORRADOR, PENDIENTE_APROBACION, RECHAZADO ni CANCELADO en /radar o /featured (ni a APROBADOR/ADMINISTRADOR)', async () => {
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

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import { campusHttpModule } from '../../../src/modules/campus/module';
import type { AppConfig } from '../../../src/config/env';
import { CampusMapper } from '../../../src/modules/campus/mappers/campus.mapper';
import { CampusServiceImpl } from '../../../src/modules/campus/services/impl/campus.service.impl';
import { CampusPlace, CampusService } from '../../../src/modules/campus/models/domain/building';
import {
  buildBuilding,
  buildFaculty,
  buildProgram,
  buildSportsFacility,
  InMemoryCampusRepository,
} from '../support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_jwt_secret_with_sufficient_length_123',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Campus API (Endpoints y Manejo de Errores)', () => {
  let app: FastifyInstance;
  let repository: InMemoryCampusRepository;

  const tokenFor = (role: string, id = 'user-1') =>
    `Bearer ${app.jwt.sign({ id, email: `${id}@escuelaing.edu.co`, fullName: 'Test User', role })}`;

  beforeEach(async () => {
    repository = new InMemoryCampusRepository();
    const service = new CampusServiceImpl(repository);
    const mapper = new CampusMapper();

    app = await buildApp(config, () => ({
      modules: [campusHttpModule({ campusService: service, campusMapper: mapper })],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('GET /health responde 200 con status ok', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', service: 'eci-mycampus-backend' });
  });

  describe('Consultas públicas (RF-MAP-01, RF-LUG-01, RF-LUG-02, RF-SRV-01, RF-FAC-01, RF-PRO-01)', () => {
    it('GET /api/v1/campus/buildings retorna lista de edificios con soporte de geometría SVG (RF-MAP-01, RF-MAP-05)', async () => {
      const b = buildBuilding();
      repository.buildings.set(b.id!, b);

      const res = await app.inject({ method: 'GET', url: '/api/v1/campus/buildings' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toHaveLength(1);
      expect(res.json()[0]).toMatchObject({
        code: 'BLQ-A',
        name: 'Edificio A',
        hasSvgGeometry: true,
      });
    });

    it('GET /api/v1/campus/buildings/:id retorna detalle de edificio', async () => {
      const b = buildBuilding();
      repository.buildings.set(b.id!, b);

      const res = await app.inject({ method: 'GET', url: `/api/v1/campus/buildings/${b.code}` });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        id: b.id,
        code: 'BLQ-A',
      });
    });

    it('GET /api/v1/campus/buildings/:id retorna 404 si el edificio no existe', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/campus/buildings/BLQ-INEXISTENTE' });
      expect(res.statusCode).toBe(404);
    });

    it('GET /api/v1/campus/places retorna espacios físicos filtrados (RF-LUG-02, RF-MAP-04)', async () => {
      const p = new CampusPlace({
        id: 'plc-1',
        buildingId: 'bld-1',
        name: 'Laboratorio L-1',
        floor: 'Piso 2',
        maxPhysicalCapacity: 25,
        type: 'LABORATORIO',
        isActive: true,
      });
      repository.places.set(p.id!, p);

      const res = await app.inject({ method: 'GET', url: '/api/v1/campus/places?type=LABORATORIO' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toHaveLength(1);
      expect(res.json()[0].name).toBe('Laboratorio L-1');
    });

    it('GET /api/v1/campus/services retorna servicios esenciales con horarios (RF-SRV-01, RN-012)', async () => {
      const s = new CampusService({
        id: 'srv-1',
        name: 'Biblioteca Jorge Álvarez',
        serviceType: 'BIBLIOTECA',
        operatingHours: '07:00 - 21:00',
        phone: '1234567',
        buildingId: 'bld-bib',
        isActive: true,
      });
      repository.services.set(s.id!, s);

      const res = await app.inject({ method: 'GET', url: '/api/v1/campus/services' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toHaveLength(1);
      expect(res.json()[0].serviceType).toBe('BIBLIOTECA');
      expect(res.json()[0].operatingHours).toBe('07:00 - 21:00');
    });

    it('GET /api/v1/campus/faculties retorna facultades', async () => {
      const f = buildFaculty();
      repository.faculties.set(f.id!, f);

      const res = await app.inject({ method: 'GET', url: '/api/v1/campus/faculties' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toHaveLength(1);
      expect(res.json()[0].name).toBe('Ingeniería de Sistemas');
    });

    it('GET /api/v1/campus/programs retorna programas académicos (RF-PRO-01)', async () => {
      const prog = buildProgram();
      repository.programs.set(prog.id!, prog);

      const res = await app.inject({ method: 'GET', url: '/api/v1/campus/programs' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toHaveLength(1);
      expect(res.json()[0].code).toBe('ESIS');
    });

    it('los edificios y escenarios traen su ubicación en el mapa, y null si aún no la tienen', async () => {
      const located = buildBuilding({ id: 'b-1', code: 'BLQ-A' });
      const pending = buildBuilding({ id: 'b-2', code: 'BLQ-J', svgElementId: null, latitude: null, longitude: null });
      repository.buildings.set(located.id!, located);
      repository.buildings.set(pending.id!, pending);
      const sports = buildSportsFacility();
      repository.sports.set(sports.id!, sports);

      const buildings = await app.inject({ method: 'GET', url: '/api/v1/campus/buildings' });
      const sportsRes = await app.inject({ method: 'GET', url: '/api/v1/campus/sports' });
      const byCode = (code: string) => buildings.json().find((b: { code: string }) => b.code === code);

      expect(byCode('BLQ-A')).toMatchObject({ latitude: 4.78282, longitude: -74.04252 });
      expect(byCode('BLQ-J')).toMatchObject({ latitude: null, longitude: null });
      expect(sportsRes.json()[0]).toMatchObject({ latitude: 4.78308, longitude: -74.04564 });
    });

    it('GET /api/v1/campus/sports retorna escenarios deportivos', async () => {
      const s = buildSportsFacility();
      repository.sports.set(s.id!, s);

      const res = await app.inject({ method: 'GET', url: '/api/v1/campus/sports' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toHaveLength(1);
      expect(res.json()[0].code).toBe('CANCHA-FUTBOL');
    });
  });

  describe('Consola Administrativa de Campus (RF-ADM-02A, RF-ADM-02B, RF-ADM-02C, RN-013, RN-020)', () => {
    it('bloquea acceso administrativo a usuarios no autenticados o con rol no autorizado', async () => {
      const unauthRes = await app.inject({
        method: 'POST',
        url: '/api/v1/campus/admin/buildings',
        payload: { code: 'BLQ-X', name: 'Bloque X', floorsCount: 1 },
      });
      expect(unauthRes.statusCode).toBe(401);

      const studentRes = await app.inject({
        method: 'POST',
        url: '/api/v1/campus/admin/buildings',
        headers: { authorization: tokenFor('ESTUDIANTE') },
        payload: { code: 'BLQ-X', name: 'Bloque X', floorsCount: 1 },
      });
      expect(studentRes.statusCode).toBe(403);
    });

    it('POST /api/v1/campus/admin/buildings crea un edificio exitosamente con rol ADMIN (RF-ADM-02A)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/campus/admin/buildings',
        headers: { authorization: tokenFor('ADMIN') },
        payload: {
          code: 'BLQ-G',
          name: 'Bloque G',
          description: 'Aulas de posgrado',
          svgElementId: 'ECI-BLQ-G',
          floorsCount: 3,
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({
        code: 'BLQ-G',
        name: 'Bloque G',
        hasSvgGeometry: true,
      });
    });

    describe('ubicación del edificio (latitud y longitud)', () => {
      const create = (extra: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/campus/admin/buildings',
          headers: { authorization: tokenFor('ADMIN') },
          payload: { code: 'BLQ-M', name: 'Bloque M', floorsCount: 2, ...extra },
        });

      it('crea un edificio con coordenadas y las devuelve', async () => {
        const res = await create({ latitude: 4.7831, longitude: -74.0445 });

        expect(res.statusCode).toBe(201);
        expect(res.json()).toMatchObject({ latitude: 4.7831, longitude: -74.0445 });
      });

      it('sin coordenadas el edificio queda sin ubicar (null), no con un valor inventado', async () => {
        const res = await create({});

        expect(res.statusCode).toBe(201);
        expect(res.json()).toMatchObject({ latitude: null, longitude: null });
      });

      it.each([
        ['solo latitud', { latitude: 4.78 }],
        ['solo longitud', { longitude: -74.04 }],
        ['latitud fuera de rango', { latitude: 95, longitude: -74.04 }],
        ['longitud fuera de rango', { latitude: 4.78, longitude: -200 }],
        ['coordenadas de texto', { latitude: '4.78', longitude: '-74.04' }],
      ])('rechaza %s con 400', async (_caso, coords) => {
        expect((await create(coords)).statusCode).toBe(400);
      });

      it('actualiza las coordenadas de un edificio existente', async () => {
        const building = buildBuilding({ id: 'b-9', code: 'BLQ-N', latitude: null, longitude: null });
        repository.buildings.set(building.id!, building);

        const res = await app.inject({
          method: 'PUT',
          url: `/api/v1/campus/admin/buildings/${building.id}`,
          headers: { authorization: tokenFor('ADMIN') },
          payload: { latitude: 4.7835, longitude: -74.0431 },
        });

        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ latitude: 4.7835, longitude: -74.0431 });
      });
    });

    it('POST /api/v1/campus/admin/places crea aula verificando aforo RN-020 (RF-ADM-02B)', async () => {
      const b = buildBuilding();
      repository.buildings.set(b.id!, b);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/campus/admin/places',
        headers: { authorization: tokenFor('ADMIN') },
        payload: {
          buildingId: b.id!,
          name: 'Salón G-201',
          floor: 'Piso 2',
          maxPhysicalCapacity: 45,
          type: 'AULA',
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({
        name: 'Salón G-201',
        maxPhysicalCapacity: 45,
      });
    });

    it('PATCH /api/v1/campus/admin/buildings/:id/status rechaza inactivación ante eventos futuros (RN-013)', async () => {
      const b = buildBuilding({ id: 'bld-active-events' });
      repository.buildings.set(b.id!, b);
      repository.futureEventsPerBuilding.set(b.id!, 2);

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/campus/admin/buildings/${b.id}/status`,
        headers: { authorization: tokenFor('ADMIN') },
        payload: {
          isActive: false,
          reason: 'Obras de infraestructura',
        },
      });

      expect(res.statusCode).toBe(422);
      expect(res.json().mensaje).toContain('RN-013');
    });

    it('POST /api/v1/campus/admin/services crea servicio con formato de horario validado RN-012 (RF-ADM-02C)', async () => {
      const b = buildBuilding();
      repository.buildings.set(b.id!, b);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/campus/admin/services',
        headers: { authorization: tokenFor('ADMIN') },
        payload: {
          buildingId: b.id!,
          name: 'Punto de Salud Bloque A',
          serviceType: 'ENFERMERIA',
          operatingHours: '08:00 - 18:00',
          phone: '6789012',
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({
        name: 'Punto de Salud Bloque A',
        operatingHours: '08:00 - 18:00',
      });
    });

    it('rechaza Bearer inválido o expirado con 401 incluso en rutas públicas del campus y permite acceso con JWT válido', async () => {
      const b = buildBuilding();
      repository.buildings.set(b.id!, b);

      expect((await app.inject({ method: 'GET', url: '/api/v1/campus/buildings' })).statusCode).toBe(200);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/campus/buildings',
            headers: { authorization: tokenFor('ESTUDIANTE') },
          })
        ).statusCode,
      ).toBe(200);

      for (const badAuth of [
        'Bearer invalid.jwt.token',
        `Bearer ${app.jwt.sign({ id: 'u1', role: 'ESTUDIANTE' }, { expiresIn: '-5s' })}`,
        'Bearer',
      ]) {
        const res = await app.inject({
          method: 'GET',
          url: '/api/v1/campus/buildings',
          headers: { authorization: badAuth },
        });
        expect(res.statusCode, badAuth).toBe(401);
      }
    });
  });
});

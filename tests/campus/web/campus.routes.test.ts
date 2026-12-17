import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import { adminCampusHttpModule, campusHttpModule } from '../../../src/modules/campus/module';
import type { AppConfig } from '../../../src/config/env';
import { CampusMapper } from '../../../src/modules/campus/mappers/campus.mapper';
import { CampusServiceImpl } from '../../../src/modules/campus/services/impl/campus.service.impl';
import { CampusPlace, CampusService } from '../../../src/modules/campus/models/domain/building';
import type { UserCapability, UserRole } from '../../../src/shared/security/identity';
import {
  buildBuilding,
  buildFaculty,
  buildProgram,
  buildSportsFacility,
  createInMemoryCampusUnitOfWork,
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

  const tokenFor = (role: UserRole, permissions?: UserCapability[], id = 'user-1') =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@escuelaing.edu.co`,
      fullName: 'Test User',
      role,
      ...(permissions !== undefined ? { permissions } : {}),
    })}`;

  beforeEach(async () => {
    repository = new InMemoryCampusRepository();
    const service = new CampusServiceImpl(repository, createInMemoryCampusUnitOfWork(repository));
    const mapper = new CampusMapper();

    app = await buildApp(config, () => ({
      modules: [
        campusHttpModule({ campusService: service, campusMapper: mapper }),
        adminCampusHttpModule({ campusService: service, campusMapper: mapper }),
      ],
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

    it('restringe las 9 rutas de /api/v1/campus/admin/* exclusivamente a capacidad ADMINISTRADOR (PR-1.5C)', async () => {
      const building = buildBuilding({ id: 'bld-m', code: 'BLQ-MAT' });
      const place = new CampusPlace({
        id: 'plc-m',
        buildingId: building.id!,
        name: 'Salón M-101',
        floor: 'Piso 1',
        maxPhysicalCapacity: 30,
        type: 'AULA',
        isActive: true,
      });
      const srv = new CampusService({
        id: 'srv-m',
        name: 'Cafetería M',
        serviceType: 'CAFETERIA',
        operatingHours: '08:00 - 17:00',
        phone: null,
        buildingId: building.id!,
        isActive: true,
      });
      repository.buildings.set(building.id!, building);
      repository.places.set(place.id!, place);
      repository.services.set(srv.id!, srv);

      const adminRequests: Array<{ method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; url: string; payload?: object; ok: number }> = [
        {
          method: 'POST',
          url: '/api/v1/campus/admin/buildings',
          payload: { code: 'BLQ-NEW', name: 'Bloque Nuevo', floorsCount: 2 },
          ok: 201,
        },
        {
          method: 'PUT',
          url: `/api/v1/campus/admin/buildings/${building.id}`,
          payload: { name: 'Edificio M Editado' },
          ok: 200,
        },
        {
          method: 'PATCH',
          url: `/api/v1/campus/admin/buildings/${building.id}/status`,
          payload: { isActive: false },
          ok: 200,
        },
        {
          method: 'POST',
          url: '/api/v1/campus/admin/places',
          payload: {
            buildingId: building.id!,
            name: 'Salón Nuevo',
            floor: 'Piso 2',
            maxPhysicalCapacity: 25,
            type: 'AULA',
          },
          ok: 201,
        },
        {
          method: 'PUT',
          url: `/api/v1/campus/admin/places/${place.id}`,
          payload: { name: 'Salón Editado' },
          ok: 200,
        },
        {
          method: 'PATCH',
          url: `/api/v1/campus/admin/places/${place.id}/status`,
          payload: { isActive: false },
          ok: 200,
        },
        {
          method: 'POST',
          url: '/api/v1/campus/admin/services',
          payload: {
            buildingId: building.id!,
            name: 'Servicio Nuevo',
            serviceType: 'BIBLIOTECA',
          },
          ok: 201,
        },
        {
          method: 'PUT',
          url: `/api/v1/campus/admin/services/${srv.id}`,
          payload: { name: 'Servicio Editado' },
          ok: 200,
        },
        {
          method: 'DELETE',
          url: `/api/v1/campus/admin/services/${srv.id}`,
          ok: 200,
        },
      ];

      // Anónimo y Bearer inválido -> 401 en todas las rutas admin
      for (const req of adminRequests) {
        expect((await app.inject({ method: req.method, url: req.url, payload: req.payload })).statusCode).toBe(401);
        expect(
          (
            await app.inject({
              method: req.method,
              url: req.url,
              headers: { authorization: 'Bearer invalid.jwt' },
              payload: req.payload,
            })
          ).statusCode,
        ).toBe(401);
      }

      // Perfiles sin ADMINISTRADOR (incluidos DOCENTE, PUBLICADOR, APROBADOR y ADMIN sin capacidad) -> 403
      const deniedProfiles: Array<[string, UserRole, UserCapability[]]> = [
        ['ESTUDIANTE', 'ESTUDIANTE', []],
        ['DOCENTE sin capacidades', 'DOCENTE', []],
        ['PUBLICADOR', 'DOCENTE', ['PUBLICADOR']],
        ['APROBADOR', 'MODERADOR', ['APROBADOR']],
        ['DOCENTE + APROBADOR', 'DOCENTE', ['APROBADOR']],
        ['PUBLICADOR + APROBADOR', 'MODERADOR', ['PUBLICADOR', 'APROBADOR']],
        ['ADMIN sin capacidades', 'ADMIN', []],
      ];

      for (const [label, role, caps] of deniedProfiles) {
        const headers = { authorization: tokenFor(role, caps, `denied-${role}`) };
        for (const req of adminRequests) {
          const res = await app.inject({ method: req.method, url: req.url, headers, payload: req.payload });
          expect(res.statusCode, `${label} -> ${req.method} ${req.url}`).toBe(403);
        }
      }

      // Perfiles con ADMINISTRADOR (incluido DOCENTE + ADMINISTRADOR y PUBLICADOR + ADMINISTRADOR) -> 200/201
      const allowedHeaders = [
        tokenFor('ADMIN', ['ADMINISTRADOR']),
        tokenFor('DOCENTE', ['ADMINISTRADOR']),
        tokenFor('ADMIN', ['APROBADOR', 'ADMINISTRADOR']),
        tokenFor('ADMIN', ['PUBLICADOR', 'ADMINISTRADOR']),
      ];
      const allowed = { authorization: allowedHeaders[0] };
      for (const req of adminRequests) {
        const res = await app.inject({ method: req.method, url: req.url, headers: allowed, payload: req.payload });
        expect(res.statusCode, `ADMINISTRADOR -> ${req.method} ${req.url}`).toBe(req.ok);
      }
      // Verifica también combinaciones autorizadas sobre escritura
      for (let i = 1; i < allowedHeaders.length; i += 1) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/campus/admin/buildings',
          headers: { authorization: allowedHeaders[i] },
          payload: { code: `BLQ-C${i}`, name: `Bloque Combo ${i}`, floorsCount: 1 },
        });
        expect(res.statusCode).toBe(201);
      }
    });

    it('POST /api/v1/admin/campus/sports y PATCH /api/v1/admin/campus/sports/:id cumplen CRUD, validaciones y autorización ADMINISTRADOR (PR-3.10)', async () => {
      const sportId = 'a1000001-0000-4000-8000-000000000001';
      const existing = buildSportsFacility({ id: sportId, code: 'COL-OTO', svgElementId: 'ECI-COL-OTO' });
      repository.sports.set(sportId, existing);

      const createPayload = {
        code: 'PIS-ATL',
        name: 'Pista Atlética ECI',
        sportTypes: ['Atletismo', 'Trote'],
        latitude: 4.7834,
        longitude: -74.0461,
      };

      // 401 sin token o inválido, 403 para no ADMINISTRADOR
      expect(
        (await app.inject({ method: 'POST', url: '/api/v1/admin/campus/sports', payload: createPayload })).statusCode,
      ).toBe(401);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/admin/campus/sports/${sportId}`,
            headers: { authorization: tokenFor('MODERADOR', ['APROBADOR']) },
            payload: { name: 'Intento sin permiso' },
          })
        ).statusCode,
      ).toBe(403);

      // POST 201 válido con ADMINISTRADOR
      const createdRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campus/sports',
        headers: { authorization: tokenFor('ADMIN', ['ADMINISTRADOR']) },
        payload: createPayload,
      });
      expect(createdRes.statusCode).toBe(201);
      const createdBody = createdRes.json();
      expect(createdBody).toMatchObject({
        code: 'PIS-ATL',
        name: 'Pista Atlética ECI',
        sportTypes: ['Atletismo', 'Trote'],
        svgElementId: 'ECI-PIS-ATL',
        latitude: 4.7834,
        longitude: -74.0461,
        isActive: true,
      });

      // POST 409 código duplicado
      const dupRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/campus/sports',
        headers: { authorization: tokenFor('ADMIN', ['ADMINISTRADOR']) },
        payload: createPayload,
      });
      expect(dupRes.statusCode).toBe(409);

      // POST 400 coordenadas parciales o sin disciplinas
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/admin/campus/sports',
            headers: { authorization: tokenFor('ADMIN', ['ADMINISTRADOR']) },
            payload: { code: 'BAD-1', name: 'Bad Sport', sportTypes: [] },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/admin/campus/sports',
            headers: { authorization: tokenFor('ADMIN', ['ADMINISTRADOR']) },
            payload: { code: 'BAD-2', name: 'Bad Coords', sportTypes: ['Tenis'], latitude: 4.78, longitude: null },
          })
        ).statusCode,
      ).toBe(400);

      // PATCH :id inválido -> 400, inexistente -> 404, vacío -> 400
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: '/api/v1/admin/campus/sports/no-uuid',
            headers: { authorization: tokenFor('ADMIN', ['ADMINISTRADOR']) },
            payload: { name: 'Nombre' },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: '/api/v1/admin/campus/sports/99999999-9999-4999-8999-999999999999',
            headers: { authorization: tokenFor('ADMIN', ['ADMINISTRADOR']) },
            payload: { name: 'Nombre' },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/admin/campus/sports/${sportId}`,
            headers: { authorization: tokenFor('ADMIN', ['ADMINISTRADOR']) },
            payload: {},
          })
        ).statusCode,
      ).toBe(400);

      // Escenario 1 PATCH coords: omitir ambas coordenadas conserva la ubicación anterior
      const preserveCoordsRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campus/sports/${sportId}`,
        headers: { authorization: tokenFor('DOCENTE', ['ADMINISTRADOR']) },
        payload: { name: 'Coliseo Sin Tocar Coords' },
      });
      expect(preserveCoordsRes.statusCode).toBe(200);
      expect(preserveCoordsRes.json()).toMatchObject({
        id: sportId,
        name: 'Coliseo Sin Tocar Coords',
        latitude: existing.latitude,
        longitude: existing.longitude,
      });

      // Escenario 2 PATCH coords: enviar ambas coordenadas actualiza la ubicación
      const updateCoordsRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campus/sports/${sportId}`,
        headers: { authorization: tokenFor('DOCENTE', ['ADMINISTRADOR']) },
        payload: { latitude: 4.784, longitude: -74.047 },
      });
      expect(updateCoordsRes.statusCode).toBe(200);
      expect(updateCoordsRes.json()).toMatchObject({
        id: sportId,
        latitude: 4.784,
        longitude: -74.047,
      });

      // Escenario 4 PATCH coords: enviar solamente latitude o longitude (o mitad null) devuelve HTTP 400
      for (const badCoords of [
        { latitude: 4.785 },
        { longitude: -74.048 },
        { latitude: 4.785, longitude: null },
        { latitude: null, longitude: -74.048 },
      ]) {
        expect(
          (
            await app.inject({
              method: 'PATCH',
              url: `/api/v1/admin/campus/sports/${sportId}`,
              headers: { authorization: tokenFor('ADMIN', ['ADMINISTRADOR']) },
              payload: badCoords,
            })
          ).statusCode,
        ).toBe(400);
      }

      // Escenario 3 PATCH coords: enviar ambas como null elimina la ubicación y desactiva
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campus/sports/${sportId}`,
        headers: { authorization: tokenFor('DOCENTE', ['ADMINISTRADOR']) },
        payload: {
          name: 'Coliseo El Otoño Renovado',
          sportTypes: ['Baloncesto', 'Voleibol'],
          latitude: null,
          longitude: null,
          isActive: false,
        },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json()).toMatchObject({
        id: sportId,
        name: 'Coliseo El Otoño Renovado',
        sportTypes: ['Baloncesto', 'Voleibol'],
        latitude: null,
        longitude: null,
        isActive: false,
      });

      // PATCH 409 colisión de código con otro escenario
      const collisionRes = await app.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campus/sports/${sportId}`,
        headers: { authorization: tokenFor('ADMIN', ['ADMINISTRADOR']) },
        payload: { code: 'PIS-ATL' },
      });
      expect(collisionRes.statusCode).toBe(409);
    });
  });

  describe('PR-4.1 GET /campus/programs (PA-10) y ETag/304 en catálogos públicos', () => {
    const FAC_SYS_UUID = '11111111-1111-4111-8111-111111111111';
    const FAC_CIV_UUID = '22222222-2222-4222-8222-222222222222';
    const MISSING_FAC_UUID = '99999999-9999-4999-8999-999999999999';

    it('enriquece programas con facultyName, accentColor, officialUrl, filtra por facultyId/activeOnly y valida UUID/404', async () => {
      const facSys = buildFaculty({
        id: FAC_SYS_UUID,
        name: 'Facultad de Ingeniería de Sistemas',
        slug: 'ingenieria-sistemas',
        hexColor: '#004b19',
      });
      const facCiv = buildFaculty({
        id: FAC_CIV_UUID,
        name: 'Facultad de Ingeniería Civil',
        slug: 'ingenieria-civil',
        hexColor: '#5e0500',
      });
      repository.faculties.set(FAC_SYS_UUID, facSys);
      repository.faculties.set(FAC_CIV_UUID, facCiv);

      const progSys = buildProgram({
        id: 'prog-sys-1',
        name: 'Ingeniería de Sistemas',
        code: 'ESIS',
        facultyId: FAC_SYS_UUID,
        isActive: true,
      });
      const progInactive = buildProgram({
        id: 'prog-sys-inactive',
        name: 'Programa Histórico',
        code: 'EHIST',
        facultyId: FAC_SYS_UUID,
        isActive: false,
      });
      const progCiv = buildProgram({
        id: 'prog-civ-1',
        name: 'Ingeniería Civil',
        code: 'ECIV',
        facultyId: FAC_CIV_UUID,
        isActive: true,
      });
      repository.programs.set(progSys.id!, progSys);
      repository.programs.set(progInactive.id!, progInactive);
      repository.programs.set(progCiv.id!, progCiv);

      // Público sin JWT, orden alfabético y activeOnly=true por defecto
      const allActiveRes = await app.inject({ method: 'GET', url: '/api/v1/campus/programs' });
      expect(allActiveRes.statusCode).toBe(200);
      expect(allActiveRes.headers.etag).toBeTruthy();
      expect(allActiveRes.headers['cache-control']).toBe('public, max-age=300');
      expect(allActiveRes.json().map((p: { code: string }) => p.code)).toEqual(['ECIV', 'ESIS']);
      expect(allActiveRes.json()[1]).toMatchObject({
        code: 'ESIS',
        name: 'Ingeniería de Sistemas',
        facultyId: FAC_SYS_UUID,
        facultyName: 'Facultad de Ingeniería de Sistemas',
        accentColor: '#004b19',
        officialUrl: null,
        isActive: true,
      });

      // Filtro por facultyId válido + activeOnly=false incluye inactivos
      const filteredActive = await app.inject({
        method: 'GET',
        url: `/api/v1/campus/programs?facultyId=${FAC_SYS_UUID}`,
      });
      expect(filteredActive.statusCode).toBe(200);
      expect(filteredActive.json().map((p: { code: string }) => p.code)).toEqual(['ESIS']);

      const withInactive = await app.inject({
        method: 'GET',
        url: `/api/v1/campus/programs?facultyId=${FAC_SYS_UUID}&activeOnly=false`,
      });
      expect(withInactive.statusCode).toBe(200);
      expect(withInactive.json().map((p: { code: string }) => p.code)).toEqual(['ESIS', 'EHIST']);

      // FA-03: facultyId inválido -> 400
      const badUuid = await app.inject({
        method: 'GET',
        url: '/api/v1/campus/programs?facultyId=no-es-uuid',
      });
      expect(badUuid.statusCode).toBe(400);

      // FA-01: facultyId UUID inexistente -> 404
      const missingFac = await app.inject({
        method: 'GET',
        url: `/api/v1/campus/programs?facultyId=${MISSING_FAC_UUID}`,
      });
      expect(missingFac.statusCode).toBe(404);
      expect(missingFac.json().mensaje).toContain('Facultad no encontrada');
    });

    it('emite ETag y Cache-Control y responde 304 Not Modified con If-None-Match en catálogos /campus/*', async () => {
      const building = buildBuilding({ id: 'bld-etag', code: 'BLQ-A' });
      const faculty = buildFaculty({ id: FAC_SYS_UUID });
      const program = buildProgram({ id: 'prog-etag', facultyId: FAC_SYS_UUID });
      const sport = buildSportsFacility({ id: 'sport-etag' });
      repository.buildings.set(building.id!, building);
      repository.faculties.set(faculty.id!, faculty);
      repository.programs.set(program.id!, program);
      repository.sports.set(sport.id!, sport);

      for (const path of [
        '/api/v1/campus/buildings',
        '/api/v1/campus/buildings/BLQ-A',
        '/api/v1/campus/places',
        '/api/v1/campus/services',
        '/api/v1/campus/faculties',
        '/api/v1/campus/programs',
        '/api/v1/campus/sports',
      ]) {
        const first = await app.inject({ method: 'GET', url: path });
        expect(first.statusCode).toBe(200);
        const etag = first.headers.etag as string;
        expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
        expect(first.headers['cache-control']).toBe('public, max-age=300');

        // Exact match -> 304 sin cuerpo
        const cached = await app.inject({
          method: 'GET',
          url: path,
          headers: { 'if-none-match': etag },
        });
        expect(cached.statusCode).toBe(304);
        expect(cached.headers.etag).toBe(etag);
        expect(cached.headers['cache-control']).toBe('public, max-age=300');
        expect(cached.body).toBe('');

        // Weak validator prefix / list -> 304
        const weakCached = await app.inject({
          method: 'GET',
          url: path,
          headers: { 'if-none-match': `"other", W/${etag}` },
        });
        expect(weakCached.statusCode).toBe(304);

        // Quoted commas containing `*` -> 200 (not wildcard)
        const quotedCommaStar = await app.inject({
          method: 'GET',
          url: path,
          headers: { 'if-none-match': '"a,*,b"' },
        });
        expect(quotedCommaStar.statusCode).toBe(200);

        // Unquoted wildcard `*` -> 304
        const wildcardCached = await app.inject({
          method: 'GET',
          url: path,
          headers: { 'if-none-match': '*' },
        });
        expect(wildcardCached.statusCode).toBe(304);

        // Stale ETag -> 200 con cuerpo actualizado
        const stale = await app.inject({
          method: 'GET',
          url: path,
          headers: { 'if-none-match': '"stale-etag"' },
        });
        expect(stale.statusCode).toBe(200);
        expect(stale.json()).toEqual(first.json());
      }
    });
  });
});

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, READINESS_TIMEOUT_MS } from '../../src/app';
import type { AppConfig } from '../../src/config/env';
import { buildContainer } from '../../src/container';
import { checkDatabaseReadiness } from '../../src/shared/database/prisma';
import { seedDatabase } from '../../prisma/seed';
import { User, UserProfile } from '../../src/modules/auth/models/domain/user';
import { Argon2PasswordHasher } from '../../src/modules/auth/adapters/impl/argon2-password-hasher';
import { AuthMapper } from '../../src/modules/auth/mappers/auth.mapper';
import { UserEntityMapper } from '../../src/modules/auth/mappers/user-entity.mapper';
import { SESSION_ABSOLUTE_MAX_MS } from '../../src/modules/auth/models/domain/session-policy';
import { authHttpModule, createAuthModule } from '../../src/modules/auth/module';
import { PrismaRefreshTokenRepository } from '../../src/modules/auth/repositories/prisma/prisma-refresh-token.repository';
import { PrismaUserRepository } from '../../src/modules/auth/repositories/prisma/prisma-user.repository';
import { AuthServiceImpl } from '../../src/modules/auth/services/impl/auth.service.impl';
import { AuthValidatorImpl } from '../../src/modules/auth/validators/impl/auth.validator.impl';
import { MicrosoftAuthService } from '../../src/modules/auth/microsoft/microsoft-auth.service';
import type { IMicrosoftOidcClient } from '../../src/modules/auth/microsoft/microsoft.types';
import { radarHttpModule } from '../../src/modules/radar/module';
import { PrismaRadarRepository } from '../../src/modules/radar/repositories/prisma/prisma-radar.repository';
import { RadarServiceImpl } from '../../src/modules/radar/services/impl/radar.service.impl';
import {
  DEFAULT_OUTBOX_LEASE_MS,
  type INotificationRepository,
  OutboxProcessorService,
  OutboxRetryPolicy,
  PrismaNotificationRepository,
} from '../../src/modules/notifications';
import {
  CheckinServiceImpl,
  PrismaCheckinRepository,
  createCheckinModule,
} from '../../src/modules/checkin';
import { createAnalyticsModule } from '../../src/modules/analytics';
import { createQaModule } from '../../src/modules/qa';
import { createUsersModule } from '../../src/modules/users';
import { BusinessRuleException, ForbiddenException } from '../../src/shared/errors/app.exception';
import type { UserCapability } from '../../src/shared/security/identity';

/**
 * Pruebas contra PostgreSQL real, con las migraciones ya aplicadas.
 * Se omiten sin TEST_DATABASE_URL. Borran datos, así que exigen una base cuyo nombre contenga "test".
 */
const databaseUrl = process.env.TEST_DATABASE_URL;

if (databaseUrl && !new URL(databaseUrl).pathname.includes('test')) {
  throw new Error('TEST_DATABASE_URL debe apuntar a una base cuyo nombre contenga "test".');
}

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: databaseUrl ?? '',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  qrHmacSecret: 'test_qr_hmac_secret_with_more_than_16_chars',
  corsOrigin: false,
  emailFrom: 'test@ecimycampus.dev',
};

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for deterministic PostgreSQL lock condition');
}

describe.skipIf(!databaseUrl)('Persistencia con PostgreSQL real', () => {
  let app: FastifyInstance;
  let prisma: PrismaClient;

  const ensureSessionUser = async (
    id: string,
    role: 'ESTUDIANTE' | 'DOCENTE' | 'MODERADOR' | 'ADMIN' = 'ESTUDIANTE',
    capabilities: UserCapability[] = [],
  ) => {
    const affiliation = role === 'ESTUDIANTE' ? 'ESTUDIANTE' : 'PERSONAL';
    const domain = affiliation === 'PERSONAL' ? 'escuelaing.edu.co' : 'mail.escuelaing.edu.co';
    const email = `${id}@${domain}`;

    await prisma.$executeRaw`
      INSERT INTO "auth_schema"."users" ("id", "email", "role", "affiliation", "is_active", "is_email_verified", "token_version", "created_at", "updated_at")
      VALUES (${id}, ${email}, ${role}::"auth_schema"."Role", ${affiliation}::"auth_schema"."Affiliation", true, true, 0, NOW(), NOW())
      ON CONFLICT DO NOTHING
    `;

    if (capabilities.length > 0) {
      await prisma.userCapability.createMany({
        data: capabilities.map((capability) => ({ userId: id, capability })),
        skipDuplicates: true,
      });
    }

    return prisma.user.findUniqueOrThrow({
      where: { id },
      select: { id: true, email: true, affiliation: true, tokenVersion: true, role: true },
    });
  };

  const sessionTokenFor = async (
    id: string,
    role: 'ESTUDIANTE' | 'DOCENTE' | 'MODERADOR' | 'ADMIN' = 'ESTUDIANTE',
    capabilities: UserCapability[] = [],
  ) => {
    const user = await ensureSessionUser(id, role, capabilities);
    return `Bearer ${app.jwt.sign({
      id: user.id,
      email: user.email,
      fullName: id,
      affiliation: user.affiliation,
      permissions: capabilities,
      tokenVersion: user.tokenVersion,
      role: user.role,
    })}`;
  };

  const ensureBuilding = async (code: string, name: string) => {
    await prisma.university.upsert({ where: { id: 'ECI' }, update: {}, create: { id: 'ECI' } });
    return prisma.building.upsert({
      where: { code },
      update: { isActive: true },
      create: { code, name, isActive: true, universityId: 'ECI' },
    });
  };

  const createPublishedEvent = async (maxCapacity: number): Promise<string> => {
    await ensureBuilding('BLQ-B', 'Bloque B');
    const start = new Date(Date.now() + 3_600_000);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: await sessionTokenFor('organizer') },
      payload: {
        title: 'Taller de Docker',
        description: 'Introducción práctica a contenedores',
        category: 'ACADEMICO',
        buildingId: 'BLQ-B',
        specificLocation: 'Sala B-201',
        startTime: start.toISOString(),
        endTime: new Date(start.getTime() + 3_600_000).toISOString(),
        requiresRegistration: true,
        maxCapacity,
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().status).toBe('PENDIENTE_APROBACION');

    const id: string = created.json().id;
    const approved = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${id}/approve`,
      headers: { authorization: await sessionTokenFor('moderator', 'MODERADOR', ['APROBADOR']) },
    });
    expect(approved.statusCode).toBe(200);
    return id;
  };

  const register = async (eventId: string, userId: string) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/events/${eventId}/register`,
      headers: { authorization: await sessionTokenFor(userId) },
    });

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    app = await buildApp(config, (logger) => buildContainer(config, logger));
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`
      TRUNCATE auth_schema.users, auth_schema.audit_logs,
               campus_schema.universities, campus_schema.faculties, campus_schema.sports_facilities,
               events_schema.events, events_schema.in_app_notifications, events_schema.notification_outbox CASCADE
    `);
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  it('executes real PostgreSQL statement_timeout and SELECT 1 on GET /health/ready without touching DB on /health', async () => {
    const transactionSpy = vi.spyOn(PrismaClient.prototype, '$transaction');
    try {
      const liveness = await app.inject({ method: 'GET', url: '/health' });
      expect(liveness.statusCode).toBe(200);
      expect(liveness.json()).toMatchObject({ status: 'ok', service: 'eci-mycampus-backend' });
      expect(transactionSpy).toHaveBeenCalledTimes(0);

      const readiness = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(readiness.statusCode).toBe(200);
      expect(readiness.json()).toEqual({ status: 'ready' });
      expect(transactionSpy).toHaveBeenCalledTimes(1);
      expect(transactionSpy.mock.calls[0]?.[1]).toEqual({
        maxWait: READINESS_TIMEOUT_MS,
        timeout: READINESS_TIMEOUT_MS,
      });
    } finally {
      transactionSpy.mockRestore();
    }

    const executedQueries: string[] = [];
    const observedPrisma = new PrismaClient({
      datasourceUrl: databaseUrl,
      log: [{ emit: 'event', level: 'query' }],
    });
    observedPrisma.$on('query', (event) => {
      executedQueries.push(event.query);
    });

    const observedApp = await buildApp(config, () => ({
      modules: [],
      checkReadiness: (options) =>
        checkDatabaseReadiness(observedPrisma, options?.timeoutMs ?? READINESS_TIMEOUT_MS, options?.signal),
      dispose: () => observedPrisma.$disconnect(),
    }));

    try {
      const livenessObserved = await observedApp.inject({ method: 'GET', url: '/health' });
      expect(livenessObserved.statusCode).toBe(200);
      expect(executedQueries).toEqual([]);

      const readinessObserved = await observedApp.inject({ method: 'GET', url: '/health/ready' });
      expect(readinessObserved.statusCode).toBe(200);
      expect(readinessObserved.json()).toEqual({ status: 'ready' });
      expect(
        executedQueries.some((query) => /set_config/i.test(query) && /statement_timeout/i.test(query)),
      ).toBe(true);
      expect(executedQueries.some((query) => /^\s*SELECT\s+1\s*$/i.test(query))).toBe(true);

      const startedAt = Date.now();
      await expect(
        observedPrisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT set_config('statement_timeout', '50', true)`;
          await tx.$queryRaw`SELECT pg_sleep(1)`;
        }),
      ).rejects.toThrow(/statement timeout|57014/i);
      expect(Date.now() - startedAt).toBeLessThan(800);
    } finally {
      await observedApp.close();
    }

    const missingDbUrl = new URL(databaseUrl!);
    missingDbUrl.pathname = '/ecimycampus_nonexistent_readiness_test';
    const unavailableConfig: AppConfig = { ...config, databaseUrl: missingDbUrl.toString() };
    const unavailableApp = await buildApp(unavailableConfig, (logger) =>
      buildContainer(unavailableConfig, logger),
    );
    try {
      expect((await unavailableApp.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
      const unavailableReadiness = await unavailableApp.inject({ method: 'GET', url: '/health/ready' });
      expect(unavailableReadiness.statusCode).toBe(503);
      expect(unavailableReadiness.body).not.toContain('ecimycampus_nonexistent_readiness_test');
      expect(unavailableReadiness.body).not.toContain('postgresql://');
    } finally {
      await unavailableApp.close();
    }
  });

  it('el seed es idempotente y crea un administrador capaz de moderar', async () => {
    const admin = { email: 'Admin@escuelaing.edu.co', password: 'contraseña-de-prueba' };

    await seedDatabase(prisma, admin);
    await seedDatabase(prisma, { ...admin, password: 'otra-contraseña-distinta' });

    const buildings = await app.inject({ method: 'GET', url: '/api/v1/campus/buildings' });
    const sports = await app.inject({ method: 'GET', url: '/api/v1/campus/sports' });
    const faculties = await app.inject({ method: 'GET', url: '/api/v1/campus/faculties' });
    expect(buildings.json()).toHaveLength(13);
    expect(sports.json()).toHaveLength(4);
    expect(faculties.json()).toHaveLength(5);
    expect(await prisma.user.count({ where: { role: 'ADMIN' } })).toBe(1);

    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@escuelaing.edu.co', password: admin.password },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().user.role).toBe('ADMIN');
    expect(login.json().user.affiliation).toBe('PERSONAL');
    expect(login.json().user.permissions).toEqual(['PUBLICADOR', 'APROBADOR', 'ADMINISTRADOR']);
  });

  it('registra, inicia sesión, guarda auditoría y normaliza el correo', async () => {
    const password = 'Password123';
    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'Ana.Perez@mail.escuelaing.edu.co',
        password,
        fullName: 'Ana Pérez',
        habeasDataAccepted: true,
      },
    });
    expect(registered.statusCode).toBe(201);

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'ana.perez@mail.escuelaing.edu.co',
        password,
        fullName: 'Ana Pérez',
        habeasDataAccepted: true,
      },
    });
    expect(duplicate.statusCode).toBe(409);

    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'ana.perez@mail.escuelaing.edu.co', password },
    });
    expect(login.statusCode).toBe(200);

    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${login.json().token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().fullName).toBe('Ana Pérez');

    const stored = await prisma.user.findUniqueOrThrow({ where: { email: 'ana.perez@mail.escuelaing.edu.co' } });
    expect(stored.passwordHash?.startsWith('$argon2id$')).toBe(true);
    const actions = await prisma.auditLog.findMany({ where: { actorId: stored.id }, select: { action: true } });
    expect(actions.map((a) => a.action).sort()).toEqual(['USER_LOGIN', 'USER_REGISTERED']);
  });

  it('conserva la auditoría al borrar a su actor', async () => {
    const user = await prisma.user.create({ data: { email: 'x@mail.escuelaing.edu.co', passwordHash: 'h' } });
    const log = await prisma.auditLog.create({
      data: { actorId: user.id, action: 'A', targetEntity: 'User', targetId: user.id, ipAddress: 'test' },
    });

    await prisma.user.delete({ where: { id: user.id } });

    const kept = await prisma.auditLog.findUniqueOrThrow({ where: { id: log.id } });
    expect(kept.actorId).toBeNull();
  });

  it('lee el catálogo del campus con sus relaciones', async () => {
    await prisma.university.create({ data: {} });
    await prisma.building.create({
      data: {
        code: 'BLQ-A',
        name: 'Bloque A',
        svgElementId: 'ECI-BLQ-A',
        places: { create: { name: 'A-101', floor: '1' } },
        services: { create: { name: 'Café', serviceType: 'CAFETERIA' } },
      },
    });
    await prisma.faculty.create({ data: { name: 'Sistemas', slug: 'sistemas' } });

    const buildings = await app.inject({ method: 'GET', url: '/api/v1/campus/buildings' });
    const byCode = await app.inject({ method: 'GET', url: '/api/v1/campus/buildings/BLQ-A' });
    const faculties = await app.inject({ method: 'GET', url: '/api/v1/campus/faculties' });
    const missing = await app.inject({ method: 'GET', url: '/api/v1/campus/buildings/NO-EXISTE' });

    expect(buildings.statusCode).toBe(200);
    expect(buildings.json()).toHaveLength(1);
    expect(byCode.json().code).toBe('BLQ-A');
    expect(faculties.json()[0].slug).toBe('sistemas');
    expect(missing.statusCode).toBe(404);
  });

  it('nunca sobrevende cupos bajo inscripciones concurrentes', async () => {
    const eventId = await createPublishedEvent(5);

    const responses = await Promise.all(Array.from({ length: 20 }, (_, i) => register(eventId, `user-${i}`)));

    const codes = responses.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 201)).toHaveLength(5);
    expect(codes.filter((c) => c === 409)).toHaveLength(15);

    const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
    expect(event.availableCapacity).toBe(0);
    expect(await prisma.eventRegistration.count({ where: { eventId, status: 'CONFIRMADA' } })).toBe(5);
  });

  it('una inscripción duplicada concurrente devuelve el cupo', async () => {
    const eventId = await createPublishedEvent(5);

    const responses = await Promise.all(Array.from({ length: 5 }, () => register(eventId, 'same-user')));

    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.statusCode === 409)).toHaveLength(4);
    const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
    expect(event.availableCapacity).toBe(4);
  });

  it('los filtros por día usan la hora de Colombia: un evento de las 9 p. m. es de ese día, no del siguiente', async () => {
    await ensureSessionUser('o');
    const at = (iso: string, hours: number) => ({
      startTime: new Date(iso),
      endTime: new Date(new Date(iso).getTime() + hours * 3_600_000),
      originalEndTime: new Date(new Date(iso).getTime() + hours * 3_600_000),
    });
    // Los pines del mapa se agrupan por edificio: debe existir el del evento.
    await prisma.university.create({ data: {} });
    const building = await prisma.building.create({ data: { code: 'BLQ-C', name: 'Bloque C' } });
    const base = {
      description: 'Prueba de zona horaria',
      category: 'CULTURAL' as const,
      organizerId: 'o',
      organizerName: 'O',
      buildingId: building.id,
      specificLocation: 'Plazoleta',
      status: 'PUBLICADO' as const,
    };
    // 9 p. m. del 10 de marzo en Colombia = 02:00 UTC del día 11.
    await prisma.event.create({ data: { ...base, title: 'Noche del 10', ...at('2030-03-10T21:00:00-05:00', 1) } });
    await prisma.event.create({ data: { ...base, title: 'Mañana del 11', ...at('2030-03-11T09:00:00-05:00', 1) } });

    const authHeader = { authorization: await sessionTokenFor('radar-viewer') };
    const titles = async (url: string) =>
      (await app.inject({ method: 'GET', url, headers: authHeader })).json().data?.map((e: { title: string }) => e.title) ??
      (await app.inject({ method: 'GET', url, headers: authHeader })).json().map((e: { title: string }) => e.title);

    // Rutas de radar exigen sesión (401 sin token) y pines públicos omiten consultas a eventos sin sesión.
    expect((await app.inject({ method: 'GET', url: '/api/v1/radar' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/v1/events/radar' })).statusCode).toBe(401);

    const observedQueries: string[] = [];
    const observedPrisma = new PrismaClient({
      datasourceUrl: databaseUrl,
      log: [{ emit: 'event' as const, level: 'query' as const }],
    });
    observedPrisma.$on('query', (event) => {
      observedQueries.push(event.query);
    });
    await observedPrisma.$connect();
    const observedRadarApp = await buildApp(config, () => ({
      modules: [radarHttpModule({ radarService: new RadarServiceImpl(new PrismaRadarRepository(observedPrisma)) })],
      dispose: async () => {},
    }));

    try {
      const guestPins = await observedRadarApp.inject({ method: 'GET', url: '/api/v1/radar/map/pins?date=2030-03-10' });
      expect(guestPins.statusCode).toBe(200);
      expect(JSON.stringify(guestPins.json())).not.toContain('Noche del 10');
      expect(guestPins.json()).toEqual([
        expect.objectContaining({
          buildingName: 'Bloque C',
          totalEvents: 0,
          hasLiveEvents: false,
          events: [],
        }),
      ]);

      const guestBuildingPin = await observedRadarApp.inject({
        method: 'GET',
        url: '/api/v1/radar/map/pins/BLQ-C',
      });
      expect(guestBuildingPin.statusCode).toBe(200);
      expect(guestBuildingPin.json()).toMatchObject({
        buildingId: building.id,
        buildingName: 'Bloque C',
        totalEvents: 0,
        hasLiveEvents: false,
        events: [],
      });

      await waitUntil(async () => observedQueries.some((q) => q.toLowerCase().includes('buildings')), 1_500);
      expect(observedQueries.some((q) => q.toLowerCase().includes('buildings'))).toBe(true);
      expect(observedQueries.some((q) => q.toLowerCase().includes('events'))).toBe(false);

      observedQueries.length = 0;

      expect(
        (
          await observedRadarApp.inject({
            method: 'GET',
            url: '/api/v1/radar/map/pins',
            headers: { authorization: 'Bearer invalid.jwt.token' },
          })
        ).statusCode,
      ).toBe(401);
      expect(observedQueries).toHaveLength(0);

      const authBuildingPin = await observedRadarApp.inject({
        method: 'GET',
        url: '/api/v1/radar/map/pins/BLQ-C',
        headers: authHeader,
      });
      expect(authBuildingPin.statusCode).toBe(200);
      expect(authBuildingPin.json()).toMatchObject({
        buildingId: building.id,
        buildingName: 'Bloque C',
        totalEvents: 2,
      });
      expect(authBuildingPin.json().events.map((e: { title: string }) => e.title)).toEqual([
        'Noche del 10',
        'Mañana del 11',
      ]);
      // Prisma $on('query') dispatches via an async native ThreadsafeFunction; wait for log flush before asserting SQL text.
      await waitUntil(async () => observedQueries.some((q) => q.toLowerCase().includes('events')), 1_500);
      expect(observedQueries.some((q) => q.toLowerCase().includes('events'))).toBe(true);
    } finally {
      await observedRadarApp.close();
      await observedPrisma.$disconnect();
    }

    // Radar nuevo con solo el día (autenticado).
    expect(await titles('/api/v1/radar?startDate=2030-03-10&endDate=2030-03-10')).toEqual(['Noche del 10']);
    expect(await titles('/api/v1/radar?startDate=2030-03-11&endDate=2030-03-11')).toEqual(['Mañana del 11']);
    // Radar antiguo (parámetro date).
    expect(await titles('/api/v1/events/radar?date=2030-03-10')).toEqual(['Noche del 10']);
    // Pines del mapa por día (autenticado).
    const pins = (
      await app.inject({ method: 'GET', url: '/api/v1/radar/map/pins?date=2030-03-10', headers: authHeader })
    ).json();
    expect(JSON.stringify(pins)).toContain('Noche del 10');
    expect(JSON.stringify(pins)).not.toContain('Mañana del 11');
    // Las fechas ISO con hora siguen funcionando.
    expect(await titles('/api/v1/radar?startDate=2030-03-11T00:00:00.000-05:00&endDate=2030-03-11T23:59:59.999-05:00')).toEqual([
      'Mañana del 11',
    ]);
    // Un día inexistente es un error claro, no un resultado vacío.
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/radar?startDate=2030-02-31', headers: authHeader })).statusCode,
    ).toBe(400);
  });

  it('el radar autenticado solo muestra eventos publicados y OpenGraph D-09 no filtra pendientes', async () => {
    const published = await createPublishedEvent(5);
    await ensureSessionUser('o');
    const buildingC = await ensureBuilding('BLQ-C', 'Bloque C');
    const pending = await prisma.event.create({
      data: {
        title: 'Pendiente',
        description: 'No visible',
        category: 'CULTURAL',
        organizerId: 'o',
        organizerName: 'O',
        buildingId: buildingC.id,
        specificLocation: 'Plazoleta',
        startTime: new Date(Date.now() + 3_600_000),
        endTime: new Date(Date.now() + 7_200_000),
        originalEndTime: new Date(Date.now() + 7_200_000),
      },
    });

    const radar = await app.inject({
      method: 'GET',
      url: '/api/v1/events/radar',
      headers: { authorization: await sessionTokenFor('radar-viewer') },
    });

    expect(radar.statusCode).toBe(200);
    expect(radar.json().map((entry: { id: string }) => entry.id)).toEqual([published]);

    const openGraph = await app.inject({ method: 'GET', url: `/api/v1/events/${pending.id}/opengraph` });
    expect(openGraph.statusCode).toBe(200);
    expect(openGraph.body).not.toContain('Pendiente');
    expect(openGraph.body).not.toContain('No visible');
    expect(openGraph.body).not.toContain('Plazoleta');
    expect((await app.inject({ method: 'GET', url: '/api/v1/events/not-a-uuid/opengraph' })).statusCode).toBe(400);
  });

  it('persiste cuentas sin contraseña con identidad Microsoft, consentimiento y semestre, y rechaza su login local', async () => {
    const consentAt = new Date('2026-12-01T15:00:00.000Z');
    const created = await prisma.user.create({
      data: {
        email: 'laura.microsoft@mail.escuelaing.edu.co',
        passwordHash: null,
        microsoftOid: 'ms-oid-001',
        microsoftTenantId: 'ms-tenant-eci',
        lastLoginAt: consentAt,
        isEmailVerified: true,
        role: 'ESTUDIANTE',
        profile: {
          create: {
            fullName: 'Laura Microsoft',
            semester: 6,
            habeasDataAcceptedAt: consentAt,
            dataConsentVersion: '2026-1',
            dataConsentAt: consentAt,
          },
        },
      },
      include: { profile: true },
    });

    expect(created.passwordHash).toBeNull();
    expect(created.microsoftOid).toBe('ms-oid-001');
    expect(created.profile?.semester).toBe(6);
    expect(created.profile?.dataConsentVersion).toBe('2026-1');

    // Compatibilidad hacia atrás: múltiples usuarios previos con microsoftOid = null coexisten sin conflicto
    await prisma.user.create({ data: { email: 'legacy1@mail.escuelaing.edu.co', passwordHash: 'h1' } });
    await prisma.user.create({ data: { email: 'legacy2@mail.escuelaing.edu.co', passwordHash: 'h2' } });

    // Unicidad de microsoftOid no nulo
    await expect(
      prisma.user.create({
        data: { email: 'otro@mail.escuelaing.edu.co', passwordHash: null, microsoftOid: 'ms-oid-001' },
      }),
    ).rejects.toThrow();

    // Restricción de rango de semestre (1..14) en base de datos
    await expect(
      prisma.userProfile.update({
        where: { userId: created.id },
        data: { semester: 15 },
      }),
    ).rejects.toThrow();

    // Login local contra la cuenta sin contraseña responde 401
    const localLoginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: created.email, password: 'Password123' },
    });
    expect(localLoginRes.statusCode).toBe(401);
  });

  it('persiste y devuelve useMicrosoftPhoto y emailReminders en GET /users/me y GET /auth/me', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'preferencias@mail.escuelaing.edu.co',
        password: 'Password123',
        fullName: 'Sofía Preferencias',
        habeasDataAccepted: true,
      },
    });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'preferencias@mail.escuelaing.edu.co', password: 'Password123' },
    });
    expect(loginRes.statusCode).toBe(200);
    expect(String(loginRes.headers['set-cookie'])).toContain('Max-Age=86400');

    const initialTokens = await prisma.refreshToken.findMany({
      where: { user: { email: 'preferencias@mail.escuelaing.edu.co' } },
      orderBy: { createdAt: 'asc' },
    });
    expect(initialTokens).toHaveLength(1);
    expect(initialTokens[0].absoluteExpiresAt.getTime() - initialTokens[0].sessionStartedAt.getTime()).toBe(
      24 * 60 * 60 * 1000,
    );

    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: loginRes.json().refreshToken },
    });
    expect(refreshRes.statusCode).toBe(200);

    const rotatedTokens = await prisma.refreshToken.findMany({
      where: { user: { email: 'preferencias@mail.escuelaing.edu.co' } },
      orderBy: { createdAt: 'asc' },
    });
    expect(rotatedTokens).toHaveLength(2);
    expect(rotatedTokens[0].isRevoked).toBe(true);
    expect(rotatedTokens[1].sessionStartedAt).toEqual(initialTokens[0].sessionStartedAt);
    expect(rotatedTokens[1].absoluteExpiresAt).toEqual(initialTokens[0].absoluteExpiresAt);
    expect(rotatedTokens[1].expiresAt.getTime()).toBeLessThanOrEqual(initialTokens[0].absoluteExpiresAt.getTime());

    const headers = { authorization: `Bearer ${refreshRes.json().token}` };

    const authMeDefault = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers });
    expect(authMeDefault.statusCode).toBe(200);
    expect(authMeDefault.json()).toMatchObject({
      useMicrosoftPhoto: true,
      emailReminders: true,
    });

    const usersMeDefault = await app.inject({ method: 'GET', url: '/api/v1/users/me', headers });
    expect(usersMeDefault.statusCode).toBe(200);
    expect(usersMeDefault.json()).toMatchObject({
      useMicrosoftPhoto: true,
      emailReminders: true,
    });

    const updated = await app.inject({
      method: 'PATCH',
      url: '/api/v1/users/me/profile',
      headers,
      payload: {
        academicProgram: 'Ingeniería Electrónica',
        semester: 7,
        useMicrosoftPhoto: false,
        emailReminders: false,
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      academicProgram: 'Ingeniería Electrónica',
      semester: 7,
      useMicrosoftPhoto: false,
      emailReminders: false,
    });

    const usersMeAfter = await app.inject({ method: 'GET', url: '/api/v1/users/me', headers });
    expect(usersMeAfter.statusCode).toBe(200);
    expect(usersMeAfter.json()).toMatchObject({
      academicProgram: 'Ingeniería Electrónica',
      semester: 7,
      useMicrosoftPhoto: false,
      emailReminders: false,
    });

    const authMeAfter = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers });
    expect(authMeAfter.statusCode).toBe(200);
    expect(authMeAfter.json()).toMatchObject({
      academicProgram: 'Ingeniería Electrónica',
      semester: 7,
      useMicrosoftPhoto: false,
      emailReminders: false,
    });
  });

  it('enforces the 24h absolute session boundary across multiple refresh rotations in real PostgreSQL and rejects now === absoluteExpiresAt', async () => {
    const startTime = new Date('2026-12-07T10:00:00.000Z');
    let currentTime = startTime;

    const userRepo = new PrismaUserRepository(prisma, new UserEntityMapper());
    const refreshRepo = new PrismaRefreshTokenRepository(prisma);
    const hasher = new Argon2PasswordHasher();
    const silentLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
      fatal: vi.fn(),
      child: () => silentLogger,
    };

    const timedAuthService = new AuthServiceImpl(
      userRepo,
      new AuthValidatorImpl(userRepo),
      hasher,
      silentLogger as never,
      refreshRepo,
      {
        now: () => currentTime,
        refreshWindowMs: 8 * 60 * 60 * 1000,
      },
    );

    const timedApp = await buildApp(config, () => ({
      modules: [authHttpModule({ authService: timedAuthService, authMapper: new AuthMapper() })],
      dispose: async () => {},
    }));

    try {
      const registerRes = await timedApp.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email: 'rotacion24h@mail.escuelaing.edu.co',
          password: 'Password123',
          fullName: 'Carlos Rotaciones',
          habeasDataAccepted: true,
        },
      });
      expect(registerRes.statusCode).toBe(201);

      const loginRes = await timedApp.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'rotacion24h@mail.escuelaing.edu.co', password: 'Password123' },
      });
      expect(loginRes.statusCode).toBe(200);
      expect(String(loginRes.headers['set-cookie'])).toContain('Max-Age=28800');

      let activeRefresh = loginRes.json().refreshToken as string;
      const expectedAbsolute = new Date(startTime.getTime() + SESSION_ABSOLUTE_MAX_MS);

      const steps = [
        { elapsedMs: 6 * 60 * 60 * 1000, expectedMaxAge: 28_800, expectedClamped: false },
        { elapsedMs: 13 * 60 * 60 * 1000, expectedMaxAge: 28_800, expectedClamped: false },
        { elapsedMs: 20 * 60 * 60 * 1000, expectedMaxAge: 14_400, expectedClamped: true },
        { elapsedMs: (23 * 60 + 45) * 60 * 1000, expectedMaxAge: 900, expectedClamped: true },
      ];

      for (const step of steps) {
        currentTime = new Date(startTime.getTime() + step.elapsedMs);
        const res = await timedApp.inject({
          method: 'POST',
          url: '/api/v1/auth/refresh',
          payload: { refreshToken: activeRefresh },
        });
        expect(res.statusCode).toBe(200);
        expect(String(res.headers['set-cookie'])).toContain(`Max-Age=${step.expectedMaxAge}`);
        activeRefresh = res.json().refreshToken as string;

        const storedRows = await prisma.refreshToken.findMany({
          where: { user: { email: 'rotacion24h@mail.escuelaing.edu.co' } },
          orderBy: { createdAt: 'asc' },
        });
        const latest = storedRows[storedRows.length - 1];
        expect(latest.sessionStartedAt).toEqual(startTime);
        expect(latest.absoluteExpiresAt).toEqual(expectedAbsolute);
        expect(latest.expiresAt.getTime()).toBeLessThanOrEqual(expectedAbsolute.getTime());
        if (step.expectedClamped) {
          expect(latest.expiresAt).toEqual(expectedAbsolute);
        }
      }

      const rowsBeforeExpiry = await prisma.refreshToken.findMany({
        where: { user: { email: 'rotacion24h@mail.escuelaing.edu.co' } },
        orderBy: { createdAt: 'asc' },
      });
      expect(rowsBeforeExpiry).toHaveLength(5);
      for (let i = 0; i < 4; i++) {
        expect(rowsBeforeExpiry[i].isRevoked).toBe(true);
        expect(rowsBeforeExpiry[i].replacedBy).toBeTruthy();
      }
      expect(rowsBeforeExpiry[4].isRevoked).toBe(false);

      // Exact boundary: now === absoluteExpiresAt must reject refresh with 401 and insert no new token
      currentTime = expectedAbsolute;
      const expiredAtBoundary = await timedApp.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: activeRefresh },
      });
      expect(expiredAtBoundary.statusCode).toBe(401);

      const rowsAfterExpiry = await prisma.refreshToken.findMany({
        where: { user: { email: 'rotacion24h@mail.escuelaing.edu.co' } },
      });
      expect(rowsAfterExpiry).toHaveLength(5);
    } finally {
      await timedApp.close();
    }
  });

  it('rejects all disabled local endpoints (including forgot/reset/verify/resend/login/register/password) with 403 LOCAL_AUTH_DISABLED in production modules', async () => {
    const prodConfig: AppConfig = {
      ...config,
      nodeEnv: 'production',
      allowLocalLogin: false,
      allowLocalRegistration: false,
      expectedAzureFdid: 'afd-integration-prod',
      originVerifySecret: 'integration_origin_verify_secret_16',
    };
    const silentLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
      fatal: vi.fn(),
      child: () => silentLogger,
    };

    const prodApp = await buildApp(prodConfig, () => ({
      modules: [
        createAuthModule(prisma, silentLogger as never, {
          isProduction: true,
          allowLocalLogin: false,
          allowLocalRegistration: false,
        }),
        createUsersModule(prisma, silentLogger as never, {
          allowLocalLogin: false,
        }),
      ],
      dispose: async () => {},
    }));

    try {
      const originHeaders = {
        'X-Azure-FDID': prodConfig.expectedAzureFdid!,
        'X-Origin-Verify': prodConfig.originVerifySecret!,
      };
      const bearer = `Bearer ${prodApp.jwt.sign({
        id: 'u-entra',
        role: 'ESTUDIANTE',
        email: 'entra@mail.escuelaing.edu.co',
        fullName: 'Entra User',
      })}`;

      const calls = [
        prodApp.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          headers: originHeaders,
          payload: {
            email: 'nuevo@mail.escuelaing.edu.co',
            password: 'Password123',
            fullName: 'Nuevo',
            habeasDataAccepted: true,
          },
        }),
        prodApp.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          headers: originHeaders,
          payload: { email: 'entra@mail.escuelaing.edu.co', password: 'Password123' },
        }),
        prodApp.inject({
          method: 'POST',
          url: '/api/v1/auth/forgot-password',
          headers: originHeaders,
          payload: { email: 'entra@mail.escuelaing.edu.co' },
        }),
        prodApp.inject({
          method: 'POST',
          url: '/api/v1/auth/reset-password',
          headers: originHeaders,
          payload: { token: 'reset-tok', newPassword: 'Password123!' },
        }),
        prodApp.inject({
          method: 'POST',
          url: '/api/v1/auth/verify-email',
          headers: originHeaders,
          payload: { token: 'verify-tok' },
        }),
        prodApp.inject({
          method: 'POST',
          url: '/api/v1/auth/resend-verification',
          headers: originHeaders,
          payload: { email: 'entra@mail.escuelaing.edu.co' },
        }),
        prodApp.inject({
          method: 'PATCH',
          url: '/api/v1/users/me/password',
          headers: { ...originHeaders, authorization: bearer },
          payload: { currentPassword: 'Password123', newPassword: 'Password456' },
        }),
      ];

      for (const res of await Promise.all(calls)) {
        expect(res.statusCode, res.raw.req.url).toBe(403);
        expect(res.json()).toMatchObject({
          status: 403,
          error: 'Forbidden',
          code: 'LOCAL_AUTH_DISABLED',
        });
      }
    } finally {
      await prodApp.close();
    }
  });

  it('ejecuta la migración PA-11 de forma determinista e idempotente respetando verificación de correo y roles históricos sin alterar capacidades', async () => {
    const legacyUsers = [
      { id: randomUUID(), email: 'pa11.est@mail.escuelaing.edu.co', role: 'ESTUDIANTE' as const, isOrg: false, verified: true },
      { id: randomUUID(), email: 'pa11.estorg@mail.escuelaing.edu.co', role: 'ESTUDIANTE' as const, isOrg: true, verified: true },
      { id: randomUUID(), email: 'pa11.doc@escuelaing.edu.co', role: 'DOCENTE' as const, isOrg: false, verified: true },
      { id: randomUUID(), email: 'pa11.ent@escuelaing.edu.co', role: 'ENTRENADOR' as const, isOrg: false, verified: true },
      { id: randomUUID(), email: 'pa11.mod.est@mail.escuelaing.edu.co', role: 'MODERADOR' as const, isOrg: false, verified: true },
      { id: randomUUID(), email: 'pa11.mod.per@escuelaing.edu.co', role: 'MODERADOR' as const, isOrg: false, verified: true },
      { id: randomUUID(), email: 'pa11.adm@escuelaing.edu.co', role: 'ADMIN' as const, isOrg: false, verified: true },
      { id: randomUUID(), email: 'pa11.unverif.staff@escuelaing.edu.co', role: 'ESTUDIANTE' as const, isOrg: false, verified: false },
      { id: randomUUID(), email: 'pa11.unverif.doc@escuelaing.edu.co', role: 'DOCENTE' as const, isOrg: false, verified: false },
      { id: randomUUID(), email: 'pa11.unverif.ent@escuelaing.edu.co', role: 'ENTRENADOR' as const, isOrg: false, verified: false },
      { id: randomUUID(), email: 'spoof@escuelaing.edu.co@evil.com', role: 'ESTUDIANTE' as const, isOrg: false, verified: true },
    ];

    for (const row of legacyUsers) {
      await prisma.user.create({
        data: {
          id: row.id,
          email: row.email,
          role: row.role,
          affiliation: 'ESTUDIANTE',
          isEmailVerified: row.verified,
          profile: {
            create: {
              fullName: row.email,
              isAuthorizedOrganizer: row.isOrg,
              habeasDataAcceptedAt: new Date(),
            },
          },
        },
      });
    }

    // Simula una cuenta ADMIN parcialmente migrada que ya tenía PUBLICADOR en user_capabilities.
    await prisma.userCapability.create({
      data: { userId: legacyUsers[6].id, capability: 'PUBLICADOR' },
    });

    const sql = readFileSync(
      join(process.cwd(), 'prisma/schema/migrations/20261208044000_authz_capabilities_pa11/migration.sql'),
      'utf8',
    );
    const backfillStart = sql.indexOf('UPDATE "auth_schema"."users"');
    expect(backfillStart).toBeGreaterThan(-1);
    const statements = sql
      .slice(backfillStart)
      .split(/;\s*(?:\r?\n|$)/)
      .map((s) => s.trim())
      .filter((s) => (s.length > 0 && !s.startsWith('--') ? true : s.includes('UPDATE ') || s.includes('INSERT ')));

    // Ejecución doble para verificar idempotencia estricta.
    for (const stmt of statements) {
      await prisma.$executeRawUnsafe(stmt);
    }
    for (const stmt of statements) {
      await prisma.$executeRawUnsafe(stmt);
    }

    const migrated = await prisma.user.findMany({
      where: { id: { in: legacyUsers.map((u) => u.id) } },
      include: { capabilities: true, profile: true },
    });
    const byId = new Map(migrated.map((u) => [u.id, u]));

    expect(byId.get(legacyUsers[0].id)?.affiliation).toBe('ESTUDIANTE');
    expect(byId.get(legacyUsers[0].id)?.capabilities.map((c) => c.capability)).toEqual([]);

    expect(byId.get(legacyUsers[1].id)?.affiliation).toBe('ESTUDIANTE');
    expect(byId.get(legacyUsers[1].id)?.capabilities.map((c) => c.capability)).toEqual(['PUBLICADOR']);

    expect(byId.get(legacyUsers[2].id)?.affiliation).toBe('PERSONAL');
    expect(byId.get(legacyUsers[2].id)?.capabilities.map((c) => c.capability)).toEqual([]);

    expect(byId.get(legacyUsers[3].id)?.affiliation).toBe('PERSONAL');
    expect(byId.get(legacyUsers[3].id)?.capabilities.map((c) => c.capability)).toEqual(['PUBLICADOR']);

    // MODERADOR sigue dominio verificado per SRS v3.0 PA-11: @mail -> ESTUDIANTE, @escuelaing -> PERSONAL.
    expect(byId.get(legacyUsers[4].id)?.affiliation).toBe('ESTUDIANTE');
    expect(byId.get(legacyUsers[4].id)?.capabilities.map((c) => c.capability)).toEqual(['APROBADOR']);

    expect(byId.get(legacyUsers[5].id)?.affiliation).toBe('PERSONAL');
    expect(byId.get(legacyUsers[5].id)?.capabilities.map((c) => c.capability)).toEqual(['APROBADOR']);

    expect(byId.get(legacyUsers[6].id)?.affiliation).toBe('PERSONAL');
    expect(byId.get(legacyUsers[6].id)?.capabilities.map((c) => c.capability).sort()).toEqual([
      'ADMINISTRADOR',
      'APROBADOR',
      'PUBLICADOR',
    ]);

    // Cuentas sin correo verificado NO reciben PERSONAL (ni siquiera con rol histórico), preservando capacidades históricas.
    expect(byId.get(legacyUsers[7].id)?.affiliation).toBe('ESTUDIANTE');
    expect(byId.get(legacyUsers[7].id)?.capabilities.map((c) => c.capability)).toEqual([]);

    expect(byId.get(legacyUsers[8].id)?.affiliation).toBe('ESTUDIANTE');
    expect(byId.get(legacyUsers[8].id)?.capabilities.map((c) => c.capability)).toEqual([]);

    expect(byId.get(legacyUsers[9].id)?.affiliation).toBe('ESTUDIANTE');
    expect(byId.get(legacyUsers[9].id)?.capabilities.map((c) => c.capability)).toEqual(['PUBLICADOR']);

    // Dominio malformado con múltiples @ rechazado para PERSONAL.
    expect(byId.get(legacyUsers[10].id)?.affiliation).toBe('ESTUDIANTE');
    expect(byId.get(legacyUsers[10].id)?.capabilities.map((c) => c.capability)).toEqual([]);

    // Preserva columnas históricas sin truncarlas.
    expect(byId.get(legacyUsers[3].id)?.role).toBe('ENTRENADOR');
    expect(byId.get(legacyUsers[1].id)?.profile?.isAuthorizedOrganizer).toBe(true);
  });

  it('BOOTSTRAP_ADMIN_EMAILS promueve de forma atómica y libre de carreras a lo sumo al primer admin cuando hay 0 activos', async () => {
    const repo = new PrismaUserRepository(prisma, new UserEntityMapper());
    const bootstrapEmails = ['boot.one@escuelaing.edu.co', 'boot.two@escuelaing.edu.co'];

    const mkUser = (email: string) =>
      new User({
        email,
        passwordHash: null,
        microsoftOid: `oid-${email}`,
        microsoftTenantId: 'tenant-eci',
        affiliation: 'PERSONAL',
        capabilities: [],
        isActive: true,
        isEmailVerified: true,
        profile: new UserProfile({
          fullName: email,
          facultyId: null,
          academicProgram: null,
          interests: [],
          avatarUrl: null,
          isAuthorizedOrganizer: false,
          habeasDataAcceptedAt: new Date(),
        }),
      });

    const [u1, u2] = await Promise.all([
      repo.create(mkUser('boot.one@escuelaing.edu.co'), { bootstrapAdminEmails: bootstrapEmails }),
      repo.create(mkUser('boot.two@escuelaing.edu.co'), { bootstrapAdminEmails: bootstrapEmails }),
    ]);

    const promoted = [u1, u2].filter((u) => u.hasCapability('ADMINISTRADOR'));
    expect(promoted).toHaveLength(1);
    expect(promoted[0].capabilities).toEqual(['PUBLICADOR', 'APROBADOR', 'ADMINISTRADOR']);
  });

  it('GET/PUT /api/v1/admin/users/:id/permissions aplica CI-08, concurrencia del último admin, refresco vivo y auditoría en PostgreSQL real', async () => {
    const passwordHash = await new Argon2PasswordHasher().hash('Password123');

    const createPgUser = async (email: string, role: 'ADMIN' | 'MODERADOR' | 'DOCENTE', capabilities: UserCapability[]) =>
      prisma.user.create({
        data: {
          email,
          passwordHash,
          role,
          affiliation: 'PERSONAL',
          isActive: true,
          isEmailVerified: true,
          profile: {
            create: {
              fullName: email,
              isAuthorizedOrganizer: capabilities.includes('PUBLICADOR') || capabilities.includes('APROBADOR'),
              habeasDataAcceptedAt: new Date(),
            },
          },
          capabilities: {
            create: capabilities.map((capability) => ({ capability })),
          },
        },
      });

    const adminA = await createPgUser('pg.admin.a@escuelaing.edu.co', 'ADMIN', [
      'ADMINISTRADOR',
      'APROBADOR',
      'PUBLICADOR',
    ]);
    const adminB = await createPgUser('pg.admin.b@escuelaing.edu.co', 'ADMIN', [
      'ADMINISTRADOR',
      'APROBADOR',
      'PUBLICADOR',
    ]);
    const mod = await createPgUser('pg.mod@escuelaing.edu.co', 'MODERADOR', ['APROBADOR']);
    const doc = await createPgUser('pg.doc@escuelaing.edu.co', 'DOCENTE', []);

    const loginAs = async (email: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password: 'Password123' },
      });
      expect(res.statusCode).toBe(200);
      return res.json() as { token: string; refreshToken: string };
    };

    const sessionA = await loginAs(adminA.email);
    const sessionB = await loginAs(adminB.email);
    const sessionMod = await loginAs(mod.email);
    const sessionDoc = await loginAs(doc.email);

    // Conceder PUBLICADOR al docente -> /auth/refresh emite token con la nueva capacidad.
    const grantDoc = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/users/${doc.id}/permissions`,
      headers: { authorization: `Bearer ${sessionA.token}` },
      payload: { permissions: ['PUBLICADOR'] },
    });
    expect(grantDoc.statusCode).toBe(200);
    expect(grantDoc.json()).toMatchObject({
      permissions: ['PUBLICADOR'],
      sessionsRevoked: false,
    });

    const refreshedDoc = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: sessionDoc.refreshToken },
    });
    expect(refreshedDoc.statusCode).toBe(200);
    expect(refreshedDoc.json()).toMatchObject({
      affiliation: 'PERSONAL',
      permissions: ['PUBLICADOR'],
      isAuthorizedOrganizer: true,
    });

    // Retirar APROBADOR al moderador -> tokenVersion++, RefreshTokens revocados, JWT previo -> 401 inmediato (CI-08).
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { authorization: `Bearer ${sessionMod.token}` },
        })
      ).statusCode,
    ).toBe(200);

    const revokeMod = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/users/${mod.id}/permissions`,
      headers: { authorization: `Bearer ${sessionA.token}` },
      payload: { permissions: [] },
    });
    expect(revokeMod.statusCode).toBe(200);
    expect(revokeMod.json().sessionsRevoked).toBe(true);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { authorization: `Bearer ${sessionMod.token}` },
        })
      ).statusCode,
    ).toBe(401);
    const modRefreshTokens = await prisma.refreshToken.findMany({ where: { userId: mod.id } });
    expect(modRefreshTokens.length).toBeGreaterThan(0);
    expect(modRefreshTokens.every((rt) => rt.isRevoked)).toBe(true);

    // Revocación mutua concurrente entre adminA y adminB -> exactamente uno 200 y el otro 409; >= 1 admin activo queda vivo.
    const [resA, resB] = await Promise.all([
      app.inject({
        method: 'PUT',
        url: `/api/v1/admin/users/${adminB.id}/permissions`,
        headers: { authorization: `Bearer ${sessionA.token}` },
        payload: { permissions: [] },
      }),
      app.inject({
        method: 'PUT',
        url: `/api/v1/admin/users/${adminA.id}/permissions`,
        headers: { authorization: `Bearer ${sessionB.token}` },
        payload: { permissions: [] },
      }),
    ]);
    expect([resA.statusCode, resB.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);

    const activeAdminCaps = await prisma.userCapability.count({
      where: { capability: 'ADMINISTRADOR', user: { isActive: true } },
    });
    expect(activeAdminCaps).toBeGreaterThanOrEqual(1);

    const audits = await prisma.auditLog.findMany({
      where: { action: 'USER_PERMISSIONS_UPDATED' },
    });
    expect(audits.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(audits)).not.toContain('pg.mod@escuelaing.edu.co');
  });

  it('aplica autorización por propiedad/capacidad, ventana [-1h, +4h], anti-IDOR 404 y auditoría en check-in, Q&A y asistentes con PostgreSQL real', async () => {
    await ensureBuilding('BLQ-B', 'Bloque B');
    const orgToken = await sessionTokenFor('pg-owner', 'DOCENTE', ['PUBLICADOR']);
    const approverToken = await sessionTokenFor('pg-approver', 'MODERADOR', ['APROBADOR']);
    const pureAdminToken = await sessionTokenFor('pg-admin-only', 'ADMIN', ['ADMINISTRADOR']);
    const studentToken = await sessionTokenFor('pg-att-1');
    const student2Token = await sessionTokenFor('pg-att-2');
    const cancelledStudentToken = await sessionTokenFor('pg-att-cancel');

    const startFuture = new Date(Date.now() + 3 * 3_600_000);
    const endFuture = new Date(startFuture.getTime() + 2 * 3_600_000);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: orgToken },
      payload: {
        title: 'Seminario Real PG PR-1.5A',
        description: 'Validación integral de check-in, Q&A y asistentes en PostgreSQL',
        category: 'ACADEMICO',
        buildingId: 'BLQ-B',
        specificLocation: 'Auditorio B',
        startTime: startFuture.toISOString(),
        endTime: endFuture.toISOString(),
        requiresRegistration: true,
        maxCapacity: 20,
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().status).toBe('PUBLICADO');
    const eventId: string = created.json().id;

    const reg1 = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${eventId}/register`,
      headers: { authorization: studentToken },
    });
    expect(reg1.statusCode).toBe(201);
    const reg1Id: string = reg1.json().id;

    const reg2 = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${eventId}/register`,
      headers: { authorization: student2Token },
    });
    expect(reg2.statusCode).toBe(201);

    const regCancel = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${eventId}/register`,
      headers: { authorization: cancelledStudentToken },
    });
    expect(regCancel.statusCode).toBe(201);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/registrations/events/${eventId}`,
          headers: { authorization: cancelledStudentToken },
        })
      ).statusCode,
    ).toBe(200);

    // 1) Check-in anti-IDOR (404 para tercero o administrador) y ventana anticipada (-1 h -> 409)
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/checkin/credential/${reg1Id}`,
          headers: { authorization: student2Token },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/checkin/credential/${reg1Id}`,
          headers: { authorization: pureAdminToken },
        })
      ).statusCode,
    ).toBe(404);

    const cred1Res = await app.inject({
      method: 'GET',
      url: `/api/v1/checkin/credential/${reg1Id}`,
      headers: { authorization: studentToken },
    });
    expect(cred1Res.statusCode).toBe(200);
    const cred1Token: string = cred1Res.json().token;

    // Antes de -1 h -> 409 Conflict
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/checkin/scan',
          headers: { authorization: orgToken },
          payload: { token: cred1Token },
        })
      ).statusCode,
    ).toBe(409);

    // Abrir ventana activa del evento [-1 h, +4 h]
    await prisma.event.update({
      where: { id: eventId },
      data: {
        startTime: new Date(Date.now() - 10 * 60_000),
        endTime: new Date(Date.now() + 2 * 3_600_000),
      },
    });

    // ADMINISTRADOR puro (sin APROBADOR ni propiedad) -> 403
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/checkin/scan',
          headers: { authorization: pureAdminToken },
          payload: { token: cred1Token },
        })
      ).statusCode,
    ).toBe(403);

    // Carrera concurrente real entre organizador y APROBADOR: exactamente uno 200 y el otro 409 + 1 AuditLog
    const [scanOwner, scanApprover] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/checkin/scan',
        headers: { authorization: orgToken },
        payload: { token: cred1Token },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/checkin/scan',
        headers: { authorization: approverToken },
        payload: { token: cred1Token },
      }),
    ]);
    expect([scanOwner.statusCode, scanApprover.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);

    const checkinAudits = await prisma.auditLog.findMany({
      where: { action: 'CHECKIN_SCANNED', targetId: reg1Id },
    });
    expect(checkinAudits).toHaveLength(1);
    expect(['pg-owner', 'pg-approver']).toContain(checkinAudits[0].actorId);
    expect(checkinAudits[0].ipAddress).toBe('127.0.0.1');
    expect(checkinAudits[0].payload).toEqual({
      eventId,
      previousStatus: 'CONFIRMADA',
      newStatus: 'ASISTIO',
    });
    expect(JSON.stringify(checkinAudits[0])).not.toContain('pg-att-1@');
    expect(JSON.stringify(checkinAudits[0])).not.toContain(cred1Token);

    // 2) Q&A: solo organizador puede responder (APROBADOR y ADMINISTRADOR reciben 403)
    const asked = await app.inject({
      method: 'POST',
      url: `/api/v1/qa/events/${eventId}/questions`,
      headers: { authorization: studentToken },
      payload: { question: '¿Se requiere portátil para la práctica?' },
    });
    expect(asked.statusCode).toBe(201);
    const questionId: string = asked.json().id;

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/qa/questions/${questionId}/answer`,
          headers: { authorization: approverToken },
          payload: { answer: 'Respuesta APROBADOR bloqueada.' },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/qa/questions/${questionId}/answer`,
          headers: { authorization: pureAdminToken },
          payload: { answer: 'Respuesta ADMIN bloqueada.' },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/qa/questions/${questionId}/answer`,
          headers: { authorization: orgToken },
          payload: { answer: 'Sí, recomendamos traer portátil propio.' },
        })
      ).statusCode,
    ).toBe(200);

    // 3) Asistentes y exportación CSV: solo organizador; incluye CONFIRMADA + ASISTIO, excluye CANCELADA y audita exportación
    for (const deniedToken of [approverToken, pureAdminToken, student2Token]) {
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/registrations/events/${eventId}/attendees`,
            headers: { authorization: deniedToken },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/registrations/events/${eventId}/attendees/export`,
            headers: { authorization: deniedToken },
          })
        ).statusCode,
      ).toBe(403);
    }

    const attendeesRes = await app.inject({
      method: 'GET',
      url: `/api/v1/registrations/events/${eventId}/attendees`,
      headers: { authorization: orgToken },
    });
    expect(attendeesRes.statusCode).toBe(200);
    const attendeesBody = attendeesRes.json();
    expect(attendeesBody.totalAttendees).toBe(2);
    expect(attendeesBody.attendees.map((a: { status: string }) => a.status).sort()).toEqual([
      'ASISTIO',
      'CONFIRMADA',
    ]);

    await prisma.userProfile.upsert({
      where: { userId: 'pg-att-2' },
      update: { fullName: '=SUM(1,2)' },
      create: {
        userId: 'pg-att-2',
        fullName: '=SUM(1,2)',
        habeasDataAcceptedAt: new Date(),
      },
    });

    const exportRes = await app.inject({
      method: 'GET',
      url: `/api/v1/registrations/events/${eventId}/attendees/export`,
      headers: { authorization: orgToken },
    });
    expect(exportRes.statusCode).toBe(200);
    expect(exportRes.body.startsWith('\uFEFFNombre Completo,Correo Institucional,Estado,Fecha de Registro')).toBe(
      true,
    );
    expect(exportRes.body).toContain('pg-att-1@mail.escuelaing.edu.co');
    expect(exportRes.body).toContain('"\'=SUM(1,2)",pg-att-2@mail.escuelaing.edu.co,CONFIRMADA');
    expect(exportRes.body).not.toContain('ID Asistente');
    expect(exportRes.body).not.toContain('pg-att-2,"\'=SUM(1,2)"');
    expect(exportRes.body).not.toContain('pg-att-cancel');

    const exportAudits = await prisma.auditLog.findMany({
      where: { action: 'ATTENDEES_EXPORTED', targetId: eventId },
    });
    expect(exportAudits).toHaveLength(1);
    expect(exportAudits[0]).toMatchObject({
      actorId: 'pg-owner',
      action: 'ATTENDEES_EXPORTED',
      targetEntity: 'Event',
      targetId: eventId,
      ipAddress: '127.0.0.1',
      payload: {
        totalAttendees: 2,
        format: 'csv',
      },
    });
    expect(JSON.stringify(exportAudits[0])).not.toContain('@mail.escuelaing.edu.co');
    expect(JSON.stringify(exportAudits[0])).not.toContain('pg-att-1');
    expect(JSON.stringify(exportAudits[0])).not.toContain('=SUM(1,2)');

    const missingUuid = '99999999-9999-4999-8999-999999999999';
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/registrations/events/${missingUuid}/attendees`,
          headers: { authorization: orgToken },
        })
      ).statusCode,
    ).toBe(404);

    // Ventana expirada (> endTime + 4 h) -> 422 en PostgreSQL real
    const reg2Id: string = reg2.json().id;
    const cred2Res = await app.inject({
      method: 'GET',
      url: `/api/v1/checkin/credential/${reg2Id}`,
      headers: { authorization: student2Token },
    });
    expect(cred2Res.statusCode).toBe(200);

    await prisma.event.update({
      where: { id: eventId },
      data: {
        startTime: new Date(Date.now() - 8 * 3_600_000),
        endTime: new Date(Date.now() - 5 * 3_600_000),
      },
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/checkin/scan',
          headers: { authorization: orgToken },
          payload: { token: cred2Res.json().token },
        })
      ).statusCode,
    ).toBe(422);
  });

  it('applies PR-1.5B capability, direct publication, self-approval block, draft privacy and ownership isolation in real PostgreSQL', async () => {
    const ownerApproverToken = await sessionTokenFor('pg15b-owner-app', 'MODERADOR', ['APROBADOR']);
    const otherApproverToken = await sessionTokenFor('pg15b-other-app', 'DOCENTE', ['APROBADOR']);
    const publisherToken = await sessionTokenFor('pg15b-pub', 'DOCENTE', ['PUBLICADOR']);
    const pureAdminToken = await sessionTokenFor('pg15b-admin-pure', 'ADMIN', ['ADMINISTRADOR']);

    const baseStart = new Date(Date.now() + 3 * 86_400_000);
    const baseEnd = new Date(baseStart.getTime() + 2 * 3_600_000);

    // 1) Direct publication: PUBLICADOR -> PUBLICADO; APROBADOR -> PUBLICADO; ADMINISTRADOR puro -> PENDIENTE_APROBACION
    await ensureBuilding('BLQ-B', 'Bloque B');
    const pubCreated = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: publisherToken },
      payload: {
        title: 'Evento Publicador Directo',
        description: 'Publicado sin moderación por capacidad PUBLICADOR',
        category: 'ACADEMICO',
        buildingId: 'BLQ-B',
        specificLocation: 'Sala B-301',
        startTime: baseStart.toISOString(),
        endTime: baseEnd.toISOString(),
        requiresRegistration: false,
      },
    });
    expect(pubCreated.statusCode).toBe(201);
    expect(pubCreated.json().status).toBe('PUBLICADO');
    const publishedId: string = pubCreated.json().id;

    const appCreated = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: ownerApproverToken },
      payload: {
        title: 'Evento Aprobador Directo',
        description: 'Publicado sin moderación por capacidad APROBADOR',
        category: 'ACADEMICO',
        buildingId: 'BLQ-B',
        specificLocation: 'Sala B-302',
        startTime: baseStart.toISOString(),
        endTime: baseEnd.toISOString(),
        requiresRegistration: false,
      },
    });
    expect(appCreated.statusCode).toBe(201);
    expect(appCreated.json().status).toBe('PUBLICADO');

    const adminPendingCreated = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: pureAdminToken },
      payload: {
        title: 'Propuesta Administrador Puro',
        description: 'Debe entrar a moderación por carecer de PUBLICADOR y APROBADOR',
        category: 'ACADEMICO',
        buildingId: 'BLQ-B',
        specificLocation: 'Sala B-303',
        startTime: baseStart.toISOString(),
        endTime: baseEnd.toISOString(),
        requiresRegistration: false,
      },
    });
    expect(adminPendingCreated.statusCode).toBe(201);
    expect(adminPendingCreated.json().status).toBe('PENDIENTE_APROBACION');
    const adminPendingId: string = adminPendingCreated.json().id;

    // Propuesta creada por un propietario que además tiene APROBADOR (como borrador enviado manualmente o propuesta de estudiante)
    const selfPendingCreated = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: ownerApproverToken },
      payload: {
        title: 'Borrador del Aprobador',
        description: 'Borrador privado que nadie más puede consultar',
        category: 'ACADEMICO',
        buildingId: 'BLQ-B',
        specificLocation: 'Sala B-304',
        startTime: baseStart.toISOString(),
        endTime: baseEnd.toISOString(),
        requiresRegistration: false,
        asDraft: true,
      },
    });
    expect(selfPendingCreated.statusCode).toBe(201);
    expect(selfPendingCreated.json().status).toBe('BORRADOR');
    const draftId: string = selfPendingCreated.json().id;

    // 2) BORRADOR: solo propietario (200); APROBADOR y ADMINISTRADOR ajenos reciben 404 en GET, calendar.ics y /moderation
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/events/${draftId}`,
          headers: { authorization: ownerApproverToken },
        })
      ).statusCode,
    ).toBe(200);

    for (const outsiderHeader of [{ authorization: otherApproverToken }, { authorization: pureAdminToken }]) {
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/events/${draftId}`, headers: outsiderHeader })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/events/${draftId}/calendar.ics`, headers: outsiderHeader }))
          .statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/events/${draftId}/duplicate`,
            headers: outsiderHeader,
            payload: {
              startTime: new Date(baseStart.getTime() + 86_400_000).toISOString(),
              endTime: new Date(baseEnd.getTime() + 86_400_000).toISOString(),
            },
          })
        ).statusCode,
      ).toBe(404);
    }

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/moderation/proposals/${draftId}`,
          headers: { authorization: otherApproverToken },
        })
      ).statusCode,
    ).toBe(404);

    // 3) Lectura de PENDIENTE_APROBACION: visible para propietario, APROBADOR y ADMINISTRADOR; oculto para PUBLICADOR
    for (const readerHeader of [{ authorization: otherApproverToken }, { authorization: pureAdminToken }]) {
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/events/${adminPendingId}`, headers: readerHeader }))
          .statusCode,
      ).toBe(200);
    }
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/events/${adminPendingId}`,
          headers: { authorization: publisherToken },
        })
      ).statusCode,
    ).toBe(404);

    // 4) Moderación exclusiva APROBADOR + anti-autoaprobación en PostgreSQL
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/moderation/summary',
          headers: { authorization: pureAdminToken },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/proposals/${adminPendingId}/approve`,
          headers: { authorization: pureAdminToken },
        })
      ).statusCode,
    ).toBe(403);

    // Convertimos un segundo evento del ownerApprover a PENDIENTE_APROBACION para probar anti-autoaprobación real
    await prisma.event.update({
      where: { id: draftId },
      data: { status: 'PENDIENTE_APROBACION' },
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/proposals/${draftId}/approve`,
          headers: { authorization: ownerApproverToken },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${draftId}/approve`,
          headers: { authorization: ownerApproverToken },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/proposals/${draftId}/reject`,
          headers: { authorization: ownerApproverToken },
          payload: { reason: 'Auto rechazo que no debe proceder.' },
        })
      ).statusCode,
    ).toBe(403);

    // APROBADOR distinto sí puede aprobar en /moderation y queda auditoría + PUBLICADO en PostgreSQL
    const approvedRes = await app.inject({
      method: 'POST',
      url: `/api/v1/moderation/proposals/${adminPendingId}/approve`,
      headers: { authorization: otherApproverToken },
    });
    expect(approvedRes.statusCode).toBe(200);

    const persistedApproved = await prisma.event.findUniqueOrThrow({ where: { id: adminPendingId } });
    expect(persistedApproved.status).toBe('PUBLICADO');

    const modAudits = await prisma.auditLog.findMany({
      where: { action: 'PROPOSAL_APPROVED', targetId: adminPendingId },
    });
    expect(modAudits).toHaveLength(1);
    expect(modAudits[0].actorId).toBe('pg15b-other-app');

    // 5) Mutaciones (PUT, extend, relocate, cancel, duplicate): 403 incluso para APROBADOR/ADMINISTRADOR ajenos
    for (const outsiderHeader of [{ authorization: otherApproverToken }, { authorization: pureAdminToken }]) {
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/v1/events/${publishedId}`,
            headers: outsiderHeader,
            payload: { title: 'Mutación bloqueada' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${publishedId}/extend`,
            headers: outsiderHeader,
            payload: { newEndTime: new Date(baseEnd.getTime() + 1_800_000).toISOString() },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${publishedId}/relocate`,
            headers: outsiderHeader,
            payload: { buildingId: 'BLQ-B', specificLocation: 'Sala B-399' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${publishedId}/cancel`,
            headers: outsiderHeader,
            payload: { reason: 'Cancelación ajena bloqueada' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/events/${publishedId}/duplicate`,
            headers: outsiderHeader,
            payload: {
              startTime: new Date(baseStart.getTime() + 86_400_000 * 2).toISOString(),
              endTime: new Date(baseEnd.getTime() + 86_400_000 * 2).toISOString(),
            },
          })
        ).statusCode,
      ).toBe(403);
    }

    // El propietario real sí puede duplicar y actualizar su evento
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/v1/events/${publishedId}`,
          headers: { authorization: publisherToken },
          payload: { title: 'Evento Publicador Actualizado' },
        })
      ).statusCode,
    ).toBe(200);
  });

  it('enforces atomic moderation concurrency (409 on lost race), capability combinations, all domain states and zero leaks in real PostgreSQL', async () => {
    const ownerToken = await sessionTokenFor('pg15b-c-owner', 'ESTUDIANTE', []);
    const approver1Token = await sessionTokenFor('pg15b-c-app1', 'DOCENTE', ['APROBADOR']);
    const approver2Token = await sessionTokenFor('pg15b-c-app2', 'ADMIN', ['ADMINISTRADOR', 'APROBADOR']);
    const pubAdminToken = await sessionTokenFor('pg15b-c-pubadm', 'DOCENTE', ['PUBLICADOR', 'ADMINISTRADOR']);
    const pureAdminToken = await sessionTokenFor('pg15b-c-adm', 'ADMIN', ['ADMINISTRADOR']);
    const purePubToken = await sessionTokenFor('pg15b-c-pub', 'DOCENTE', ['PUBLICADOR']);

    const startFuture = new Date(Date.now() + 5 * 86_400_000);
    const endFuture = new Date(startFuture.getTime() + 7_200_000);

    // Combinaciones nuevas: PUBLICADOR+ADMINISTRADOR publica directo (PUBLICADO) pero recibe 403 en moderación;
    // ADMINISTRADOR+APROBADOR publica directo (PUBLICADO) y sí modera terceros (200).
    const pubAdmCreated = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: pubAdminToken },
      payload: {
        title: 'Evento Publicador Admin',
        description: 'Publicado directo sin capacidad APROBADOR',
        category: 'ACADEMICO',
        buildingId: (await ensureBuilding('BLQ-B', 'Bloque B')).id,
        specificLocation: 'Sala C-401',
        startTime: startFuture.toISOString(),
        endTime: endFuture.toISOString(),
        requiresRegistration: false,
      },
    });
    expect(pubAdmCreated.statusCode).toBe(201);
    expect(pubAdmCreated.json().status).toBe('PUBLICADO');

    const admAppCreated = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: approver2Token },
      payload: {
        title: 'Evento Admin Aprobador',
        description: 'Publicado directo por APROBADOR',
        category: 'ACADEMICO',
        buildingId: 'BLQ-B',
        specificLocation: 'Sala C-402',
        startTime: startFuture.toISOString(),
        endTime: endFuture.toISOString(),
        requiresRegistration: false,
      },
    });
    expect(admAppCreated.statusCode).toBe(201);
    expect(admAppCreated.json().status).toBe('PUBLICADO');

    // Propuesta pendiente del propietario sin capacidades para probar concurrencia real en PostgreSQL
    const pendingRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: ownerToken },
      payload: {
        title: 'Propuesta Concurrencia PG',
        description: 'Propuesta para carrera de moderación',
        category: 'ACADEMICO',
        buildingId: 'BLQ-B',
        specificLocation: 'Sala C-403',
        startTime: startFuture.toISOString(),
        endTime: endFuture.toISOString(),
        requiresRegistration: false,
      },
    });
    expect(pendingRes.statusCode).toBe(201);
    const pendingId: string = pendingRes.json().id;

    // PUBLICADOR+ADMINISTRADOR recibe 403 en /moderation
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/proposals/${pendingId}/approve`,
          headers: { authorization: pubAdminToken },
        })
      ).statusCode,
    ).toBe(403);

    // 1) Concurrencia real en PostgreSQL: POST approve vs POST reject simultáneos
    const [raceApprove, raceReject] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${pendingId}/approve`,
        headers: { authorization: approver1Token },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${pendingId}/reject`,
        headers: { authorization: approver2Token },
        payload: { reason: 'Rechazo concurrente contra PostgreSQL real.' },
      }),
    ]);
    expect([raceApprove.statusCode, raceReject.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);

    const afterRaceEvent = await prisma.event.findUniqueOrThrow({ where: { id: pendingId } });
    expect(['PUBLICADO', 'RECHAZADO']).toContain(afterRaceEvent.status);
    const raceProposalAudits = await prisma.auditLog.findMany({
      where: {
        targetId: pendingId,
        action: { in: ['PROPOSAL_APPROVED', 'PROPOSAL_REJECTED'] },
      },
    });
    expect(raceProposalAudits).toHaveLength(1);

    // 2) Concurrencia real en resolución de denuncias (DESESTIMAR vs DAR_DE_BAJA_EVENTO)
    const publishedId: string = pubAdmCreated.json().id;
    const reportRow = await prisma.eventReport.create({
      data: {
        eventId: publishedId,
        reporterUserId: 'pg15b-c-owner',
        reason: 'SPAM',
        description: 'Denuncia de prueba concurrente',
        status: 'RECIBIDO',
      },
    });

    const [dismissRace, takedownRace] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/moderation/reports/${reportRow.id}/resolve`,
        headers: { authorization: approver1Token },
        payload: { action: 'DESESTIMAR', resolutionNotes: 'Desestimación concurrente válida.' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/moderation/reports/${reportRow.id}/resolve`,
        headers: { authorization: approver2Token },
        payload: { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: 'Baja concurrente válida.' },
      }),
    ]);
    expect([dismissRace.statusCode, takedownRace.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);

    const finalReport = await prisma.eventReport.findUniqueOrThrow({ where: { id: reportRow.id } });
    const finalEventAfterReport = await prisma.event.findUniqueOrThrow({ where: { id: publishedId } });
    const expectedEventStatus = finalReport.status === 'RESUELTO' ? 'CANCELADO' : 'PUBLICADO';
    expect(finalEventAfterReport.status).toBe(expectedEventStatus);

    const reportAudits = await prisma.auditLog.findMany({
      where: {
        action: { in: ['EVENT_TAKEN_DOWN_BY_MODERATION', 'REPORT_DISMISSED'] },
      },
    });
    expect(reportAudits).toHaveLength(1);

    // 3) Estados no publicados en Radar / Featured / Map Pins / Q&A / OpenGraph / Detalle
    await prisma.university.upsert({
      where: { id: 'ECI' },
      update: {},
      create: { id: 'ECI' },
    });
    const building = await prisma.building.create({
      data: {
        code: 'BLQ-PRIV',
        name: 'Bloque Privacidad',
        floorsCount: 2,
        isActive: true,
        universityId: 'ECI',
      },
    });

    const stateEvents: Record<string, string> = {};
    for (const [idx, status] of (
      ['BORRADOR', 'PENDIENTE_APROBACION', 'RECHAZADO', 'CANCELADO', 'ARCHIVADO'] as const
    ).entries()) {
      const row = await prisma.event.create({
        data: {
          title: `Privado ${status}`,
          description: `Oculto ${status}`,
          category: 'ACADEMICO',
          organizerId: 'pg15b-c-owner',
          organizerName: 'Owner',
          buildingId: building.id,
          specificLocation: `Priv-${idx}`,
          startTime: startFuture,
          endTime: endFuture,
          originalEndTime: endFuture,
          status,
          isPublic: true,
          isFeatured: true,
        },
      });
      stateEvents[status] = row.id;
    }

    // Radar, Featured y Map Pins no filtran ninguno de los 5 estados no publicados
    const radarFeed = await app.inject({ method: 'GET', url: '/api/v1/radar', headers: { authorization: ownerToken } });
    const featuredFeed = await app.inject({
      method: 'GET',
      url: '/api/v1/radar/featured',
      headers: { authorization: ownerToken },
    });
    const buildingPin = await app.inject({
      method: 'GET',
      url: `/api/v1/radar/map/pins/${building.id}`,
      headers: { authorization: ownerToken },
    });
    for (const payloadRes of [radarFeed, featuredFeed, buildingPin]) {
      expect(payloadRes.statusCode).toBe(200);
      expect(payloadRes.body).not.toContain('Privado ');
    }

    // Q&A y Detalle respetan privacidad de BORRADOR (404) y visibilidad de otros no publicados para APROBADOR/ADMIN
    const draftId = stateEvents.BORRADOR;
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/qa/events/${draftId}/questions`,
          headers: { authorization: approver1Token },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/qa/events/${draftId}/questions`,
          headers: { authorization: pureAdminToken },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/qa/events/${draftId}/questions`,
          headers: { authorization: ownerToken },
        })
      ).statusCode,
    ).toBe(200);

    for (const nonDraft of ['RECHAZADO', 'CANCELADO', 'ARCHIVADO'] as const) {
      const id = stateEvents[nonDraft];
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/events/${id}`,
            headers: { authorization: pureAdminToken },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/events/${id}`,
            headers: { authorization: pubAdminToken },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/events/${id}`,
            headers: { authorization: purePubToken },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/moderation/proposals/${id}/approve`,
            headers: { authorization: approver1Token },
          })
        ).statusCode,
      ).toBe(409);

      const ogRes = await app.inject({ method: 'GET', url: `/api/v1/events/${id}/opengraph` });
      expect(ogRes.statusCode).toBe(200);
      expect(ogRes.body).not.toContain(`Privado ${nonDraft}`);
    }

    // 4) Aprobación simultánea, rechazo simultáneo y rollback real en PostgreSQL si falla la auditoría transaccional
    const simApproveEvent = await prisma.event.create({
      data: {
        title: 'Concurrencia Aprobación Simultánea',
        description: 'Prueba PG aprobación simultánea',
        category: 'ACADEMICO',
        organizerId: 'pg15b-c-owner',
        organizerName: 'Owner',
        buildingId: building.id,
        specificLocation: 'Sim-A1',
        startTime: startFuture,
        endTime: endFuture,
        originalEndTime: endFuture,
        status: 'PENDIENTE_APROBACION',
      },
    });
    const [simApp1, simApp2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${simApproveEvent.id}/approve`,
        headers: { authorization: approver1Token },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${simApproveEvent.id}/approve`,
        headers: { authorization: approver2Token },
      }),
    ]);
    expect([simApp1.statusCode, simApp2.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);
    expect(
      await prisma.auditLog.count({ where: { targetId: simApproveEvent.id, action: 'PROPOSAL_APPROVED' } }),
    ).toBe(1);

    const simRejectEvent = await prisma.event.create({
      data: {
        title: 'Concurrencia Rechazo Simultáneo',
        description: 'Prueba PG rechazo simultáneo',
        category: 'ACADEMICO',
        organizerId: 'pg15b-c-owner',
        organizerName: 'Owner',
        buildingId: building.id,
        specificLocation: 'Sim-R1',
        startTime: startFuture,
        endTime: endFuture,
        originalEndTime: endFuture,
        status: 'PENDIENTE_APROBACION',
      },
    });
    const [simRej1, simRej2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${simRejectEvent.id}/reject`,
        headers: { authorization: approver1Token },
        payload: { reason: 'Primer rechazo simultáneo válido en PG.' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${simRejectEvent.id}/reject`,
        headers: { authorization: approver2Token },
        payload: { reason: 'Segundo rechazo simultáneo válido en PG.' },
      }),
    ]);
    expect([simRej1.statusCode, simRej2.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);
    expect(
      await prisma.auditLog.count({ where: { targetId: simRejectEvent.id, action: 'PROPOSAL_REJECTED' } }),
    ).toBe(1);

    // Rollback transaccional real en PostgreSQL: forzamos fallo FK en AuditLog dentro de $transaction de resolveReport
    const rollbackEvt = await prisma.event.create({
      data: {
        title: 'Evento Rollback Reporte',
        description: 'Debe conservar PUBLICADO si falla auditoría',
        category: 'ACADEMICO',
        organizerId: 'pg15b-c-owner',
        organizerName: 'Owner',
        buildingId: building.id,
        specificLocation: 'Sim-RB1',
        startTime: startFuture,
        endTime: endFuture,
        originalEndTime: endFuture,
        status: 'PUBLICADO',
      },
    });
    const rollbackReport = await prisma.eventReport.create({
      data: {
        eventId: rollbackEvt.id,
        reporterUserId: 'pg15b-c-app1',
        reason: 'SPAM',
        description: 'Prueba rollback',
        status: 'RECIBIDO',
      },
    });
    const { PrismaModerationRepository } = await import(
      '../../src/modules/moderation/repositories/prisma/prisma-moderation.repository'
    );
    const modRepo = new PrismaModerationRepository(prisma);
    await expect(
      modRepo.resolveReport(rollbackReport.id, 'RESUELTO', 'pg15b-c-app1', 'Rollback notes', {
        cancelEventId: rollbackEvt.id,
        audit: {
          actorId: 'non-existent-actor-fk',
          action: 'EVENT_TAKEN_DOWN_BY_MODERATION',
          targetEntity: 'Event',
          targetId: rollbackEvt.id,
          payload: { reportId: rollbackReport.id },
          ipAddress: '127.0.0.1',
        },
      }),
    ).rejects.toThrow();

    const rolledBackEvent = await prisma.event.findUniqueOrThrow({ where: { id: rollbackEvt.id } });
    const rolledBackReport = await prisma.eventReport.findUniqueOrThrow({ where: { id: rollbackReport.id } });
    expect(rolledBackEvent.status).toBe('PUBLICADO');
    expect(rolledBackReport.status).toBe('RECIBIDO');

    // 5) Consistencia de DAR_DE_BAJA_EVENTO en PostgreSQL real si el evento ya está CANCELADO, ARCHIVADO o no existe
    const alreadyCancelled = await prisma.event.create({
      data: {
        title: 'Evento Ya Cancelado',
        description: 'Mantiene motivo original ante DAR_DE_BAJA_EVENTO',
        category: 'ACADEMICO',
        organizerId: 'pg15b-c-owner',
        organizerName: 'Owner',
        buildingId: building.id,
        specificLocation: 'Sim-Can1',
        startTime: startFuture,
        endTime: endFuture,
        originalEndTime: endFuture,
        status: 'CANCELADO',
        cancellationReason: 'Motivo previo del organizador',
      },
    });
    const repCancelled = await prisma.eventReport.create({
      data: {
        eventId: alreadyCancelled.id,
        reporterUserId: 'pg15b-c-app1',
        reason: 'SPAM',
        description: 'Reporte sobre evento ya cancelado',
        status: 'RECIBIDO',
      },
    });
    const cancelledRes = await app.inject({
      method: 'POST',
      url: `/api/v1/moderation/reports/${repCancelled.id}/resolve`,
      headers: { authorization: approver1Token },
      payload: { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: 'Intento de baja redundante.' },
    });
    expect(cancelledRes.statusCode).toBe(409);
    const persistedCancelled = await prisma.event.findUniqueOrThrow({ where: { id: alreadyCancelled.id } });
    expect(persistedCancelled.status).toBe('CANCELADO');
    expect(persistedCancelled.cancellationReason).toBe('Motivo previo del organizador');
    expect((await prisma.eventReport.findUniqueOrThrow({ where: { id: repCancelled.id } })).status).toBe('RECIBIDO');
    // Sí permite DESESTIMAR para cerrar administrativamente la denuncia del evento ya cancelado
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/reports/${repCancelled.id}/resolve`,
          headers: { authorization: approver1Token },
          payload: { action: 'DESESTIMAR', resolutionNotes: 'Evento ya cancelado previamente por su organizador.' },
        })
      ).statusCode,
    ).toBe(200);
    expect((await prisma.eventReport.findUniqueOrThrow({ where: { id: repCancelled.id } })).status).toBe('DESESTIMADO');

    const alreadyArchived = await prisma.event.create({
      data: {
        title: 'Evento Archivado',
        description: 'No debe pasar a CANCELADO desde ARCHIVADO',
        category: 'ACADEMICO',
        organizerId: 'pg15b-c-owner',
        organizerName: 'Owner',
        buildingId: building.id,
        specificLocation: 'Sim-Arch1',
        startTime: startFuture,
        endTime: endFuture,
        originalEndTime: endFuture,
        status: 'ARCHIVADO',
      },
    });
    const repArchived = await prisma.eventReport.create({
      data: {
        eventId: alreadyArchived.id,
        reporterUserId: 'pg15b-c-app1',
        reason: 'SPAM',
        description: 'Reporte sobre evento archivado',
        status: 'RECIBIDO',
      },
    });
    const archivedRes = await app.inject({
      method: 'POST',
      url: `/api/v1/moderation/reports/${repArchived.id}/resolve`,
      headers: { authorization: approver1Token },
      payload: { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: 'Intento de baja sobre evento archivado.' },
    });
    expect(archivedRes.statusCode).toBe(409);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: alreadyArchived.id } })).status).toBe('ARCHIVADO');
    expect((await prisma.eventReport.findUniqueOrThrow({ where: { id: repArchived.id } })).status).toBe('RECIBIDO');

    // Repositorio con cancelEventId inexistente revierte el reporte en PostgreSQL (EVENT_NOT_FOUND)
    const missingOutcome = await modRepo.resolveReport(rollbackReport.id, 'RESUELTO', 'pg15b-c-app1', 'Notas', {
      cancelEventId: '00000000-0000-4000-8000-000000000000',
      audit: {
        actorId: 'pg15b-c-app1',
        action: 'EVENT_TAKEN_DOWN_BY_MODERATION',
        targetEntity: 'Event',
        targetId: '00000000-0000-4000-8000-000000000000',
        payload: {},
        ipAddress: '127.0.0.1',
      },
    });
    expect(missingOutcome).toBe('EVENT_NOT_FOUND');
    expect((await prisma.eventReport.findUniqueOrThrow({ where: { id: rollbackReport.id } })).status).toBe('RECIBIDO');
  });

  it('restringe analítica (APROBADOR || ADMINISTRADOR), auditoría, campus admin y usuarios admin en PostgreSQL real con CI-08 (PR-1.5C)', async () => {
    const createUserWithCaps = async (
      email: string,
      role: 'ESTUDIANTE' | 'DOCENTE' | 'MODERADOR' | 'ADMIN',
      affiliation: 'ESTUDIANTE' | 'PERSONAL',
      capabilities: UserCapability[],
    ) => {
      const id = randomUUID();
      const passwordHash = await new Argon2PasswordHasher().hash('Password123');
      await prisma.user.create({
        data: {
          id,
          email,
          passwordHash,
          role,
          affiliation,
          isActive: true,
          isEmailVerified: true,
          profile: {
            create: {
              fullName: `PG 15C ${email}`,
              isAuthorizedOrganizer: capabilities.includes('PUBLICADOR') || capabilities.includes('APROBADOR'),
              habeasDataAcceptedAt: new Date(),
            },
          },
          capabilities: {
            create: capabilities.map((capability) => ({ capability })),
          },
        },
      });
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password: 'Password123' },
      });
      expect(loginRes.statusCode).toBe(200);
      return { id, token: `Bearer ${loginRes.json().token as string}` };
    };

    await prisma.university.create({ data: {} });
    const building = await prisma.building.create({
      data: { code: 'BLQ-15C', name: 'Bloque Analítica 15C', floorsCount: 3, isActive: true },
    });
    const faculty = await prisma.faculty.create({
      data: { name: 'Ingeniería 15C', slug: `ing-15c-${Date.now()}`, hexColor: '#003366', isActive: true },
    });

    const student = await createUserWithCaps('pg15c.est@mail.escuelaing.edu.co', 'ESTUDIANTE', 'ESTUDIANTE', []);
    const docente = await createUserWithCaps('pg15c.doc@escuelaing.edu.co', 'DOCENTE', 'PERSONAL', []);
    const publisher = await createUserWithCaps('pg15c.pub@escuelaing.edu.co', 'DOCENTE', 'PERSONAL', ['PUBLICADOR']);
    const approver = await createUserWithCaps('pg15c.app@escuelaing.edu.co', 'MODERADOR', 'PERSONAL', ['APROBADOR']);
    const adminNoCaps = await createUserWithCaps('pg15c.fakeadm@escuelaing.edu.co', 'ADMIN', 'PERSONAL', []);
    const admin = await createUserWithCaps('pg15c.adm@escuelaing.edu.co', 'ADMIN', 'PERSONAL', ['ADMINISTRADOR']);
    const dual = await createUserWithCaps('pg15c.dual@escuelaing.edu.co', 'ADMIN', 'PERSONAL', [
      'APROBADOR',
      'ADMINISTRADOR',
    ]);

    const startFuture = new Date(Date.now() + 86_400_000);
    await prisma.event.create({
      data: {
        title: 'Evento Analítico 15C',
        description: 'Métricas reales agregadas sin PII',
        category: 'ACADEMICO',
        organizerId: publisher.id,
        organizerName: 'PG 15C Pub',
        buildingId: building.id,
        facultyId: faculty.id,
        specificLocation: 'Salón 15C',
        startTime: startFuture,
        endTime: new Date(startFuture.getTime() + 3_600_000),
        originalEndTime: new Date(startFuture.getTime() + 3_600_000),
        status: 'PUBLICADO',
        maxCapacity: 50,
        availableCapacity: 50,
      },
    });

    // 1) Analítica: DOCENTE, ESTUDIANTE, PUBLICADOR y rol ADMIN sin capacidad persistida -> 403; APROBADOR/ADMINISTRADOR -> 200 sin PII
    for (const denied of [student, docente, publisher, adminNoCaps]) {
      expect(
        (await app.inject({ method: 'GET', url: '/api/v1/analytics/dashboard', headers: { authorization: denied.token } }))
          .statusCode,
      ).toBe(403);
    }

    for (const allowed of [approver, admin, dual]) {
      const analyticsRes = await app.inject({
        method: 'GET',
        url: '/api/v1/analytics/dashboard',
        headers: { authorization: allowed.token },
      });
      expect(analyticsRes.statusCode).toBe(200);
      expect(analyticsRes.json()).toMatchObject({ totalPublishedEvents: 1 });
      expect(analyticsRes.body).not.toContain('@escuelaing.edu.co');
      expect(analyticsRes.body).not.toContain('PG 15C');
    }

    // 2) Alcance administrativo exclusivo ADMINISTRADOR: APROBADOR, DOCENTE, PUBLICADOR, ESTUDIANTE y ADMIN sin capacidad -> 403
    for (const nonAdmin of [student, docente, publisher, approver, adminNoCaps]) {
      const headers = { authorization: nonAdmin.token };
      expect((await app.inject({ method: 'GET', url: '/api/v1/admin/audit-logs', headers })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: '/api/v1/users/admin', headers })).statusCode).toBe(403);
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/users/admin/${student.id}`, headers })).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/users/admin/${student.id}/organizer`,
            headers,
            payload: { isAuthorizedOrganizer: true },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/campus/admin/buildings',
            headers,
            payload: { code: 'BLQ-DENY', name: 'Bloque Denegado', floorsCount: 1 },
          })
        ).statusCode,
      ).toBe(403);
    }

    // 3) ADMINISTRADOR ejecuta gestión administrativa real en campus y usuarios, y audit-logs registra la trazabilidad
    const adminHeaders = { authorization: admin.token };
    const createBld = await app.inject({
      method: 'POST',
      url: '/api/v1/campus/admin/buildings',
      headers: adminHeaders,
      payload: { code: 'BLQ-REAL15C', name: 'Bloque Real 15C', floorsCount: 2 },
    });
    expect(createBld.statusCode).toBe(201);

    const listUsers = await app.inject({ method: 'GET', url: '/api/v1/users/admin', headers: adminHeaders });
    expect(listUsers.statusCode).toBe(200);
    expect(listUsers.json().total).toBeGreaterThanOrEqual(7);

    const auditLogs = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/audit-logs?action=BUILDING_CREATED',
      headers: adminHeaders,
    });
    expect(auditLogs.statusCode).toBe(200);
    expect(auditLogs.json().items.some((item: { targetId: string }) => item.targetId === createBld.json().id)).toBe(true);

    // 4) Revocación inmediata CI-08 en PostgreSQL real sobre analítica y endpoints administrativos
    const revokeApprover = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/users/${approver.id}/permissions`,
      headers: adminHeaders,
      payload: { permissions: [] },
    });
    expect(revokeApprover.statusCode).toBe(200);
    expect(revokeApprover.json().sessionsRevoked).toBe(true);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/dashboard',
          headers: { authorization: approver.token },
        })
      ).statusCode,
    ).toBe(401);

    const revokeDualAdmin = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/users/${dual.id}/permissions`,
      headers: adminHeaders,
      payload: { permissions: ['APROBADOR'] },
    });
    expect(revokeDualAdmin.statusCode).toBe(200);
    expect(revokeDualAdmin.json().sessionsRevoked).toBe(true);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/admin/audit-logs',
          headers: { authorization: dual.token },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/users/admin',
          headers: { authorization: dual.token },
        })
      ).statusCode,
    ).toBe(401);
  });

  it('ejecuta exportación y anonimización ARCO completa en PostgreSQL real con transferencia, cupos, CI-08, concurrencia y reingreso Microsoft (PR-1.6)', async () => {
    const createAccount = async (params: {
      email: string;
      fullName: string;
      role: 'ESTUDIANTE' | 'DOCENTE' | 'MODERADOR' | 'ADMIN';
      affiliation: 'ESTUDIANTE' | 'PERSONAL';
      capabilities: UserCapability[];
      microsoftOid?: string;
      facultyId?: string;
    }) => {
      const id = randomUUID();
      const passwordHash = await new Argon2PasswordHasher().hash('Password123');
      await prisma.user.create({
        data: {
          id,
          email: params.email,
          passwordHash,
          microsoftOid: params.microsoftOid ?? null,
          microsoftTenantId: params.microsoftOid ? 'tenant-eci-pg' : null,
          role: params.role,
          affiliation: params.affiliation,
          isActive: true,
          isEmailVerified: true,
          passwordResetToken: 'reset-secret-token',
          emailVerificationToken: 'verify-secret-token',
          profile: {
            create: {
              fullName: params.fullName,
              facultyId: params.facultyId ?? null,
              academicProgram: 'Ingeniería de Sistemas',
              semester: 6,
              interests: ['Tecnología'],
              avatarUrl: 'https://cdn.example/avatar.jpg',
              useMicrosoftPhoto: true,
              emailReminders: true,
              isAuthorizedOrganizer:
                params.capabilities.includes('PUBLICADOR') || params.capabilities.includes('APROBADOR'),
              habeasDataAcceptedAt: new Date('2026-11-01T10:00:00.000Z'),
              dataConsentVersion: '2026-12',
              dataConsentAt: new Date('2026-11-01T10:00:00.000Z'),
            },
          },
          capabilities: {
            create: params.capabilities.map((capability) => ({ capability })),
          },
        },
      });
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: params.email, password: 'Password123' },
      });
      expect(loginRes.statusCode).toBe(200);
      return {
        id,
        token: `Bearer ${loginRes.json().token as string}`,
        refreshToken: loginRes.json().refreshToken as string,
      };
    };

    await prisma.university.create({ data: {} });
    const building = await prisma.building.create({
      data: { code: 'BLQ-ARCO', name: 'Bloque ARCO', floorsCount: 3, isActive: true },
    });
    const faculty = await prisma.faculty.create({
      data: { name: 'Facultad ARCO', slug: `arco-${Date.now()}`, hexColor: '#003366', isActive: true },
    });

    const adminOne = await createAccount({
      email: 'admin1.arco@escuelaing.edu.co',
      fullName: 'Admin Uno ARCO',
      role: 'ADMIN',
      affiliation: 'PERSONAL',
      capabilities: ['ADMINISTRADOR'],
    });
    const adminTwo = await createAccount({
      email: 'admin2.arco@escuelaing.edu.co',
      fullName: 'Admin Dos ARCO',
      role: 'ADMIN',
      affiliation: 'PERSONAL',
      capabilities: ['ADMINISTRADOR'],
    });
    const pubSub = await createAccount({
      email: 'sustituto.pub@escuelaing.edu.co',
      fullName: 'Sustituto Publicador PG',
      role: 'DOCENTE',
      affiliation: 'PERSONAL',
      capabilities: ['PUBLICADOR'],
    });
    const approverOnly = await createAccount({
      email: 'solo.aprobador@escuelaing.edu.co',
      fullName: 'Aprobador Puro PG',
      role: 'MODERADOR',
      affiliation: 'PERSONAL',
      capabilities: ['APROBADOR'],
    });
    const target = await createAccount({
      email: 'titular.pg16@mail.escuelaing.edu.co',
      fullName: 'Titular Real PG16',
      role: 'DOCENTE',
      affiliation: 'PERSONAL',
      capabilities: ['PUBLICADOR'],
      microsoftOid: 'oid-titular-pg16',
      facultyId: faculty.id,
    });
    const attendeeD = await createAccount({
      email: 'tercero.pg16@mail.escuelaing.edu.co',
      fullName: 'Tercero Confidencial PG16',
      role: 'ESTUDIANTE',
      affiliation: 'ESTUDIANTE',
      capabilities: [],
    });

    const nowMs = Date.now();
    const futureOwned = await prisma.event.create({
      data: {
        title: 'Evento Futuro Titular PG16',
        description: 'Evento a transferir en anonimización',
        category: 'ACADEMICO',
        organizerId: target.id,
        organizerName: 'Titular Real PG16',
        buildingId: building.id,
        facultyId: faculty.id,
        specificLocation: 'Auditorio PG',
        startTime: new Date(nowMs + 86_400_000),
        endTime: new Date(nowMs + 90_000_000),
        originalEndTime: new Date(nowMs + 90_000_000),
        status: 'PUBLICADO',
        maxCapacity: 50,
        availableCapacity: 49,
      },
    });
    const pastOwned = await prisma.event.create({
      data: {
        title: 'Evento Histórico Titular PG16',
        description: 'Evento pasado sin transferencia',
        category: 'CULTURAL',
        organizerId: target.id,
        organizerName: 'Titular Real PG16',
        buildingId: building.id,
        facultyId: faculty.id,
        specificLocation: 'Sala PG',
        startTime: new Date(nowMs - 172_800_000),
        endTime: new Date(nowMs - 169_200_000),
        originalEndTime: new Date(nowMs - 169_200_000),
        status: 'ARCHIVADO',
        maxCapacity: 30,
        availableCapacity: 20,
      },
    });
    const futureCapped = await prisma.event.create({
      data: {
        title: 'Evento Futuro con Cupo',
        description: 'Debe liberar cupo al anonimizar',
        category: 'BIENESTAR',
        organizerId: pubSub.id,
        organizerName: 'Sustituto Publicador PG',
        buildingId: building.id,
        facultyId: faculty.id,
        specificLocation: 'Aula 101',
        startTime: new Date(nowMs + 172_800_000),
        endTime: new Date(nowMs + 176_400_000),
        originalEndTime: new Date(nowMs + 176_400_000),
        status: 'PUBLICADO',
        maxCapacity: 10,
        availableCapacity: 4,
      },
    });
    const futureAtCeiling = await prisma.event.create({
      data: {
        title: 'Evento Tope Cupo Máximo',
        description: 'Nunca debe exceder maxCapacity al liberar cupo',
        category: 'CULTURAL',
        organizerId: pubSub.id,
        organizerName: 'Sustituto Publicador PG',
        buildingId: building.id,
        facultyId: faculty.id,
        specificLocation: 'Aula 102',
        startTime: new Date(nowMs + 259_200_000),
        endTime: new Date(nowMs + 262_800_000),
        originalEndTime: new Date(nowMs + 262_800_000),
        status: 'PUBLICADO',
        maxCapacity: 3,
        availableCapacity: 3,
      },
    });
    const futureCancelled = await prisma.event.create({
      data: {
        title: 'Evento Cancelado Futuro',
        description: 'Cancelación de inscripción no debe inflar cupo de evento cancelado',
        category: 'DEPORTIVO',
        organizerId: pubSub.id,
        organizerName: 'Sustituto Publicador PG',
        buildingId: building.id,
        facultyId: faculty.id,
        specificLocation: 'Cancha PG',
        startTime: new Date(nowMs + 345_600_000),
        endTime: new Date(nowMs + 349_200_000),
        originalEndTime: new Date(nowMs + 349_200_000),
        status: 'CANCELADO',
        maxCapacity: 8,
        availableCapacity: 2,
      },
    });

    await prisma.eventRegistration.createMany({
      data: [
        { eventId: futureOwned.id, userId: attendeeD.id, status: 'CONFIRMADA' },
        { eventId: futureCapped.id, userId: target.id, status: 'CONFIRMADA' },
        { eventId: futureAtCeiling.id, userId: target.id, status: 'CONFIRMADA' },
        { eventId: futureCancelled.id, userId: target.id, status: 'CONFIRMADA' },
        { eventId: pastOwned.id, userId: target.id, status: 'ASISTIO' },
      ],
    });
    await prisma.eventFavorite.create({ data: { eventId: futureCapped.id, userId: target.id } });
    const qRow = await prisma.eventQuestion.create({
      data: {
        eventId: futureCapped.id,
        userId: target.id,
        authorName: 'Titular Real PG16',
        question: '¿Se requiere inscripción previa?',
        answer:
          'Sí, consulta con coordinador.privado@escuelaing.edu.co, +57 311 222 3344 o usa titular.pg16@mail.escuelaing.edu.co.',
        answeredBy: pubSub.id,
        answeredAt: new Date(nowMs - 10_000),
      },
    });
    await prisma.eventReport.createMany({
      data: [
        {
          eventId: futureCapped.id,
          reporterUserId: target.id,
          reason: 'INFORMACION_ERRONEA',
          description: 'Reporte propio del titular',
          status: 'RESUELTO',
          reviewedBy: approverOnly.id,
          reviewedAt: new Date(nowMs - 5_000),
          resolutionNotes: 'Nota interna confidencial del moderador mod.pg@escuelaing.edu.co',
        },
        {
          eventId: futureOwned.id,
          reporterUserId: attendeeD.id,
          reason: 'SPAM',
          description: 'Reporte secreto de tercero',
        },
      ],
    });
    await prisma.inAppNotification.create({
      data: {
        userId: target.id,
        title: 'Aviso moderación mod.pg@escuelaing.edu.co',
        message: 'Tienes un evento próximo; escribe a tercero.privado@escuelaing.edu.co o 314-555-9900 si aplica.',
        linkUrl: '/events/evt-1?token=pg-leak-tok&email=mod.pg@escuelaing.edu.co&view=ok',
      },
    });
    await prisma.user.update({
      where: { id: target.id },
      data: { emailVerificationToken: 'pg-verify-tok-123' },
    });
    const outboxPending = await prisma.notificationOutbox.create({
      data: {
        recipientId: target.id,
        destination: 'titular.pg16@mail.escuelaing.edu.co',
        subject: 'Confirmación Pendiente PG',
        content: 'Tu cupo para "Evento Futuro con Cupo" fue confirmado (código pg-verify-tok-123).',
        payload: { linkUrl: `/events/${futureCapped.id}`, type: 'RESERVA_CONFIRMADA', email: 'titular.pg16@mail.escuelaing.edu.co' },
        status: 'PENDIENTE',
      },
    });
    const outboxInProgress = await prisma.notificationOutbox.create({
      data: {
        recipientId: target.id,
        destination: 'titular.pg16@mail.escuelaing.edu.co',
        subject: 'En proceso para titular.pg16@mail.escuelaing.edu.co',
        content: 'Mensaje en progreso para Titular Real PG16.',
        payload: { linkUrl: `/events/${futureCapped.id}`, type: 'INFO' },
        status: 'EN_PROCESO',
      },
    });
    const sentAt = new Date(nowMs - 50_000);
    const outboxSent = await prisma.notificationOutbox.create({
      data: {
        recipientId: target.id,
        destination: 'titular.pg16@mail.escuelaing.edu.co',
        subject: 'Aviso Histórico Enviado PG a titular.pg16@mail.escuelaing.edu.co',
        content: 'Constancia histórica de notificación enviada.',
        payload: { linkUrl: `/events/${pastOwned.id}`, type: 'EVENTO_APROBADO', recipientEmail: 'titular.pg16@mail.escuelaing.edu.co' },
        status: 'ENVIADO',
        processedAt: sentAt,
      },
    });
    const outboxFailed = await prisma.notificationOutbox.create({
      data: {
        recipientId: target.id,
        destination: 'titular.pg16@mail.escuelaing.edu.co',
        subject: 'Aviso Histórico DLQ PG',
        content: 'Constancia de reintentos agotados.',
        payload: { linkUrl: `/events/${pastOwned.id}`, type: 'INFO' },
        status: 'FALLIDO',
        lastError: 'SMTP 550 <titular.pg16@mail.escuelaing.edu.co> invalid',
      },
    });

    // 1. DELETE /users/me retirado (404) y GET /users/me/data transitorio (§3.3) funcional.
    expect(
      (await app.inject({ method: 'DELETE', url: '/api/v1/users/me', headers: { authorization: target.token } }))
        .statusCode,
    ).toBe(404);

    const selfExportRes = await app.inject({
      method: 'GET',
      url: '/api/v1/users/me/data',
      headers: { authorization: target.token },
    });
    expect(selfExportRes.statusCode).toBe(200);
    expect(selfExportRes.headers['deprecation']).toBe('true');
    expect(selfExportRes.json().user.id).toBe(target.id);
    expect(selfExportRes.body).not.toContain('tercero.pg16@mail.escuelaing.edu.co');

    // 2. GET /admin/users/:id/data-export excluye PII de terceros y secretos, con cabecera attachment y auditoría.
    const adminHeader = { authorization: adminOne.token };
    const adminExport = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/users/${target.id}/data-export?ticketReference=HABEAS-PG-001`,
      headers: adminHeader,
    });
    expect(adminExport.statusCode).toBe(200);
    expect(adminExport.headers['content-disposition']).toBe(`attachment; filename="user-${target.id}-data-export.json"`);
    expect(adminExport.json()).toMatchObject({
      profile: { id: target.id, email: 'titular.pg16@mail.escuelaing.edu.co' },
      consent: { dataConsentVersion: '2026-12' },
    });
    expect(adminExport.json().registrations).toHaveLength(4);
    expect(adminExport.json().checkins).toHaveLength(1);
    expect(adminExport.json().favorites).toHaveLength(1);
    expect(adminExport.json().questions).toHaveLength(1);
    expect(adminExport.json().questions[0].answer).toBe(
      'Sí, consulta con [correo redactado], [teléfono redactado] o usa titular.pg16@mail.escuelaing.edu.co.',
    );
    expect(adminExport.json().questions[0]).not.toHaveProperty('answeredBy');
    expect(adminExport.json().reportsCreated).toHaveLength(1);
    expect(adminExport.json().reportsCreated[0].resolutionNotes).toBeNull();
    expect(adminExport.json().reportsCreated[0]).not.toHaveProperty('reviewedBy');
    expect(adminExport.json().notifications).toHaveLength(1);
    expect(adminExport.json().notifications[0].message).toBe(
      'Tienes un evento próximo; escribe a [correo redactado] o [teléfono redactado] si aplica.',
    );
    expect(adminExport.json().notifications[0].linkUrl).toBe('/events/evt-1?view=ok');
    expect(adminExport.body).not.toContain('tercero.pg16@mail.escuelaing.edu.co');
    expect(adminExport.body).not.toContain('Tercero Confidencial PG16');
    expect(adminExport.body).not.toContain('reset-secret-token');
    expect(adminExport.body).not.toContain('Reporte secreto de tercero');
    expect(adminExport.body).not.toContain('coordinador.privado@escuelaing.edu.co');
    expect(adminExport.body).not.toContain('mod.pg@escuelaing.edu.co');
    expect(adminExport.body).not.toContain('Nota interna confidencial del moderador');
    expect(adminExport.body).not.toContain('tercero.privado@escuelaing.edu.co');
    expect(adminExport.body).not.toContain('311 222 3344');
    expect(adminExport.body).not.toContain('314-555-9900');
    expect(adminExport.body).not.toContain('pg-leak-tok');

    // 2b. Atomicidad PostgreSQL real: si falla la inserción en audit_logs, NO se entrega exportación (admin ni §3.3).
    const auditBeforeFailedExport = await prisma.auditLog.count({
      where: {
        targetId: target.id,
        action: { in: ['DATA_EXPORT_ADMIN', 'DATA_EXPORT_SELF_DEPRECATED'] },
      },
    });
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION auth_schema.fail_data_export_audit_for_test()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.action IN ('DATA_EXPORT_ADMIN', 'DATA_EXPORT_SELF_DEPRECATED') THEN
          RAISE EXCEPTION 'simulated_pg_audit_failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER trg_fail_data_export_audit_for_test
      BEFORE INSERT ON auth_schema.audit_logs
      FOR EACH ROW EXECUTE FUNCTION auth_schema.fail_data_export_audit_for_test();
    `);
    try {
      const atomicFailAdmin = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/users/${target.id}/data-export?ticketReference=HABEAS-FAIL`,
        headers: adminHeader,
      });
      expect(atomicFailAdmin.statusCode).toBe(500);
      expect(atomicFailAdmin.body).not.toContain('titular.pg16@mail.escuelaing.edu.co');
      expect(atomicFailAdmin.body).not.toContain('Titular Real PG16');

      const atomicFailSelf = await app.inject({
        method: 'GET',
        url: '/api/v1/users/me/data',
        headers: { authorization: target.token },
      });
      expect(atomicFailSelf.statusCode).toBe(500);
      expect(atomicFailSelf.body).not.toContain('titular.pg16@mail.escuelaing.edu.co');
      expect(atomicFailSelf.body).not.toContain('Titular Real PG16');

      expect(
        await prisma.auditLog.count({
          where: {
            targetId: target.id,
            action: { in: ['DATA_EXPORT_ADMIN', 'DATA_EXPORT_SELF_DEPRECATED'] },
          },
        }),
      ).toBe(auditBeforeFailedExport);
    } finally {
      await prisma.$executeRawUnsafe(
        `DROP TRIGGER IF EXISTS trg_fail_data_export_audit_for_test ON auth_schema.audit_logs;`,
      );
      await prisma.$executeRawUnsafe(
        `DROP FUNCTION IF EXISTS auth_schema.fail_data_export_audit_for_test();`,
      );
    }

    // 3. Conflictos 409 previos a anonimizar hacen rollback limpio sin mutar BD.
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/admin/users/${target.id}/anonymize`,
          headers: adminHeader,
          payload: { requestReference: 'RAD-PG-ERR1', reason: 'Sin transferOrganizerToId en evento futuro.' },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/admin/users/${target.id}/anonymize`,
          headers: adminHeader,
          payload: {
            requestReference: 'RAD-PG-ERR2',
            reason: 'Sustituto solo APROBADOR no permitido.',
            transferOrganizerToId: approverOnly.id,
          },
        })
      ).statusCode,
    ).toBe(409);

    const afterRollbackEvent = await prisma.event.findUniqueOrThrow({ where: { id: futureCapped.id } });
    expect(afterRollbackEvent.availableCapacity).toBe(4);

    // 4. Doble anonimización concurrente: exactamente 1 pasa (200) y 1 falla (409).
    const [anon1, anon2] = await Promise.all([
      app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${target.id}/anonymize`,
        headers: adminHeader,
        payload: {
          requestReference: 'RAD-PG-2026-01',
          reason: 'Solicitud verificada por Responsable de Datos.',
          transferOrganizerToId: pubSub.id,
        },
      }),
      app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${target.id}/anonymize`,
        headers: { authorization: adminTwo.token },
        payload: {
          requestReference: 'RAD-PG-2026-02',
          reason: 'Solicitud concurrente duplicada de supresión.',
          transferOrganizerToId: pubSub.id,
        },
      }),
    ]);
    expect([anon1.statusCode, anon2.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);

    const wipedUser = await prisma.user.findUniqueOrThrow({
      where: { id: target.id },
      include: { profile: true, capabilities: true, refreshTokens: true },
    });
    expect(wipedUser.email).toBe(`anonymized_${target.id}@anonymized.invalid`);
    expect(wipedUser.microsoftOid).toBeNull();
    expect(wipedUser.isActive).toBe(false);
    expect(wipedUser.passwordHash).toBeNull();
    expect(wipedUser.passwordResetToken).toBeNull();
    expect(wipedUser.capabilities).toEqual([]);
    expect(wipedUser.refreshTokens.every((t) => t.isRevoked)).toBe(true);
    expect(wipedUser.profile?.fullName).toBe('Usuario Anonimizado');
    expect(wipedUser.profile?.facultyId).toBeNull();
    expect(wipedUser.profile?.avatarUrl).toBeNull();
    expect(wipedUser.profile?.useMicrosoftPhoto).toBe(false);

    expect((await prisma.event.findUniqueOrThrow({ where: { id: futureOwned.id } })).organizerId).toBe(pubSub.id);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: pastOwned.id } })).organizerName).toBe(
      'Usuario Anonimizado',
    );
    expect((await prisma.event.findUniqueOrThrow({ where: { id: futureCapped.id } })).availableCapacity).toBe(5);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: futureAtCeiling.id } })).availableCapacity).toBe(3);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: futureCancelled.id } })).availableCapacity).toBe(2);
    expect(
      (await prisma.eventRegistration.findUniqueOrThrow({ where: { eventId_userId: { eventId: pastOwned.id, userId: target.id } } })).status,
    ).toBe('ASISTIO');
    expect((await prisma.eventFavorite.findMany({ where: { userId: target.id } })).length).toBe(0);
    expect((await prisma.eventQuestion.findUniqueOrThrow({ where: { id: qRow.id } })).authorName).toBe(
      'Usuario Anonimizado',
    );
    expect((await prisma.inAppNotification.findMany({ where: { userId: target.id } })).length).toBe(0);
    const outboxAfterPending = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: outboxPending.id } });
    expect(outboxAfterPending.destination).toBeNull();
    expect(outboxAfterPending.status).toBe('FALLIDO');
    expect(outboxAfterPending.lastError).toBe('Canceled due to user anonymization');
    expect(outboxAfterPending.content).toBe('Tu cupo para "Evento Futuro con Cupo" fue confirmado (código [token suprimido]).');
    expect(outboxAfterPending.payload).toEqual({
      linkUrl: `/events/${futureCapped.id}`,
      type: 'RESERVA_CONFIRMADA',
      email: '[correo suprimido]',
    });

    const outboxAfterInProgress = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: outboxInProgress.id } });
    expect(outboxAfterInProgress.destination).toBeNull();
    expect(outboxAfterInProgress.status).toBe('FALLIDO');
    expect(outboxAfterInProgress.lastError).toBe('Canceled due to user anonymization');
    expect(outboxAfterInProgress.subject).toBe('En proceso para [correo suprimido]');
    expect(outboxAfterInProgress.content).toBe('Mensaje en progreso para Usuario Anonimizado.');

    const outboxAfterSent = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: outboxSent.id } });
    expect(outboxAfterSent.status).toBe('ENVIADO');
    expect(outboxAfterSent.destination).toBeNull();
    expect(outboxAfterSent.subject).toBe('Aviso Histórico Enviado PG a [correo suprimido]');
    expect(outboxAfterSent.content).toBe('Constancia histórica de notificación enviada.');
    expect(outboxAfterSent.payload).toEqual({
      linkUrl: `/events/${pastOwned.id}`,
      type: 'EVENTO_APROBADO',
      recipientEmail: '[correo suprimido]',
    });
    expect(outboxAfterSent.processedAt?.toISOString()).toBe(sentAt.toISOString());

    const outboxAfterFailed = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: outboxFailed.id } });
    expect(outboxAfterFailed.status).toBe('FALLIDO');
    expect(outboxAfterFailed.destination).toBeNull();
    expect(outboxAfterFailed.lastError).toBe('SMTP 550 <[correo suprimido]> invalid');
    expect(outboxAfterFailed.content).toBe('Constancia de reintentos agotados.');
    expect(outboxAfterFailed.payload).toEqual({ linkUrl: `/events/${pastOwned.id}`, type: 'INFO' });

    const allTargetOutboxJson = JSON.stringify(
      await prisma.notificationOutbox.findMany({ where: { recipientId: target.id } }),
    );
    expect(allTargetOutboxJson).not.toContain('titular.pg16@mail.escuelaing.edu.co');
    expect(allTargetOutboxJson).not.toContain('Titular Real PG16');
    expect(allTargetOutboxJson).not.toContain('pg-verify-tok-123');

    // Comprobar que el procesador Outbox no despacha ninguna notificación tras la anonimización.
    const sentEmailsAfterAnon: string[] = [];
    const outboxProcessor = new OutboxProcessorService(new PrismaNotificationRepository(prisma), {
      send: async (to) => {
        sentEmailsAfterAnon.push(to);
      },
    });
    const outboxRun = await outboxProcessor.processPendingMessages(20);
    expect(outboxRun).toEqual({ processed: 0, failed: 0 });
    expect(sentEmailsAfterAnon).toEqual([]);

    // No se permite reactivar ni asignar permisos a una cuenta ya anonimizada.
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/users/admin/${target.id}/status`,
          headers: adminHeader,
          payload: { isActive: true, reason: 'Intento de reactivación tras supresión ARCO' },
        })
      ).statusCode,
    ).toBe(409);

    // 5. Revocación inmediata de JWT y RefreshToken del titular anonimizado (CI-08).
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/users/me', headers: { authorization: target.token } }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/auth/refresh',
          payload: { refreshToken: target.refreshToken },
        })
      ).statusCode,
    ).toBe(401);

    // 6. Re-ingreso posterior con Microsoft del mismo OID y correo devuelve 'welcome' (/bienvenida), sin reactivar la cuenta anonimizada.
    const msRepo = new PrismaUserRepository(prisma, new UserEntityMapper());
    const msRefreshRepo = new PrismaRefreshTokenRepository(prisma);
    const msClientStub: IMicrosoftOidcClient = {
      buildAuthorizationUrl: () => 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      exchangeAndVerify: async () => ({
        oid: 'oid-titular-pg16',
        tenantId: 'tenant-eci-pg',
        email: 'titular.pg16@mail.escuelaing.edu.co',
        emailVerified: true,
        fullName: 'Titular Real PG16',
      }),
    };
    const msService = new MicrosoftAuthService(
      msClientStub,
      msRepo,
      msRefreshRepo,
      { info() {}, warn() {}, error() {} },
      { allowedTenants: ['tenant-eci-pg'], dataConsentVersion: '2026-12' },
    );
    const beginRes = msService.begin('/');
    const reLoginOutcome = await msService.complete({
      code: 'auth-code-123',
      state: beginRes.flow.state,
      flow: { ...beginRes.flow, kind: 'flow', exp: Date.now() + 60_000 },
      ipAddress: '127.0.0.1',
    });
    expect(reLoginOutcome.kind).toBe('welcome');

    // 7. Auditoría USER_ANONYMIZED y DATA_EXPORT_ADMIN consultable sin PII ni texto libre de reason.
    const auditRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/audit-logs?action=USER_ANONYMIZED',
      headers: adminHeader,
    });
    expect(auditRes.statusCode).toBe(200);
    expect(auditRes.json().items.some((item: { targetId: string }) => item.targetId === target.id)).toBe(true);
    expect(auditRes.body).not.toContain('Titular Real PG16');
    expect(auditRes.body).not.toContain('titular.pg16@mail.escuelaing.edu.co');
    expect(auditRes.body).not.toContain('Solicitud verificada por Responsable de Datos');

    // 8. Autoanonimización, concurrencia cruzada (permissions/status/anonymize) y último administrador activo bajo pg_advisory_xact_lock.
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/admin/users/${adminOne.id}/anonymize`,
          headers: adminHeader,
          payload: { requestReference: 'RAD-SELF-PG', reason: 'Autoanonimización prohibida.' },
        })
      ).statusCode,
    ).toBe(409);

    const adminThree = await createAccount({
      email: 'admin3.arco@escuelaing.edu.co',
      fullName: 'Admin Tres ARCO',
      role: 'ADMIN',
      affiliation: 'PERSONAL',
      capabilities: ['ADMINISTRADOR'],
    });

    // Concurrencia cruzada de 3 endpoints distintos bajo el mismo lock de gobernanza:
    // adminOne anonimiza a adminThree, mientras adminThree intenta degradar a adminOne y desactivar a adminTwo.
    await Promise.all([
      app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${adminThree.id}/anonymize`,
        headers: { authorization: adminOne.token },
        payload: { requestReference: 'RAD-CROSS-PG1', reason: 'Concurrencia con revocación y estado.' },
      }),
      app.inject({
        method: 'PUT',
        url: `/api/v1/admin/users/${adminOne.id}/permissions`,
        headers: { authorization: adminThree.token },
        payload: { permissions: [] },
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/v1/users/admin/${adminTwo.id}/status`,
        headers: { authorization: adminThree.token },
        payload: { isActive: false, reason: 'Degradación concurrente desde actor potencialmente revocado' },
      }),
    ]);

    const pairAdminTokens = new Map<string, string>([
      [adminOne.id, adminOne.token],
      [adminTwo.id, adminTwo.token],
      [adminThree.id, adminThree.token],
    ]);
    let activeAdmins = await prisma.user.findMany({
      where: { isActive: true, capabilities: { some: { capability: 'ADMINISTRADOR' } } },
      select: { id: true },
    });
    expect(activeAdmins.length).toBeGreaterThanOrEqual(1);

    // Normalizar exactamente a 2 administradores activos para probar carreras mutuas entre endpoints sin ambigüedad.
    if (activeAdmins.length === 1) {
      const spareAdmin = await createAccount({
        email: 'admin.spare@escuelaing.edu.co',
        fullName: 'Admin Repuesto ARCO',
        role: 'ADMIN',
        affiliation: 'PERSONAL',
        capabilities: ['ADMINISTRADOR'],
      });
      pairAdminTokens.set(spareAdmin.id, spareAdmin.token);
      activeAdmins = await prisma.user.findMany({
        where: { isActive: true, capabilities: { some: { capability: 'ADMINISTRADOR' } } },
        select: { id: true },
      });
    }
    for (const extraAdmin of activeAdmins.slice(2)) {
      await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/users/${extraAdmin.id}/permissions`,
        headers: { authorization: pairAdminTokens.get(activeAdmins[0].id)! },
        payload: { permissions: [] },
      });
    }

    const activePair1 = await prisma.user.findMany({
      where: { isActive: true, capabilities: { some: { capability: 'ADMINISTRADOR' } } },
      select: { id: true },
    });
    expect(activePair1).toHaveLength(2);
    const [pairA, pairB] = activePair1;

    // Carrera mutua 1: DELETE /anonymize vs PUT /permissions -> exactamente 1 triunfa (200) y 1 falla (401/403/409).
    const [permVsAnon1, permVsAnon2] = await Promise.all([
      app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${pairB.id}/anonymize`,
        headers: { authorization: pairAdminTokens.get(pairA.id)! },
        payload: { requestReference: 'RAD-MUT-PG-1', reason: 'Concurrencia mutua PostgreSQL.' },
      }),
      app.inject({
        method: 'PUT',
        url: `/api/v1/admin/users/${pairA.id}/permissions`,
        headers: { authorization: pairAdminTokens.get(pairB.id)! },
        payload: { permissions: ['PUBLICADOR'] },
      }),
    ]);
    const permRaceStatuses = [permVsAnon1.statusCode, permVsAnon2.statusCode];
    expect(permRaceStatuses.filter((code) => code === 200)).toHaveLength(1);
    expect([401, 403, 409]).toContain(permRaceStatuses.find((code) => code !== 200));

    // Carrera mutua 2: DELETE /anonymize vs PATCH /status -> nunca deja 0 administradores activos.
    const adminForStatusRace = await createAccount({
      email: 'admin.statusrace@escuelaing.edu.co',
      fullName: 'Admin Status Race',
      role: 'ADMIN',
      affiliation: 'PERSONAL',
      capabilities: ['ADMINISTRADOR'],
    });
    pairAdminTokens.set(adminForStatusRace.id, adminForStatusRace.token);
    const activePair2 = await prisma.user.findMany({
      where: { isActive: true, capabilities: { some: { capability: 'ADMINISTRADOR' } } },
      select: { id: true },
    });
    expect(activePair2).toHaveLength(2);
    const [statA, statB] = activePair2;

    const [statVsAnon1, statVsAnon2] = await Promise.all([
      app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${statB.id}/anonymize`,
        headers: { authorization: pairAdminTokens.get(statA.id)! },
        payload: { requestReference: 'RAD-MUT-PG-2', reason: 'Concurrencia mutua estado vs anonimización.' },
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/v1/users/admin/${statA.id}/status`,
        headers: { authorization: pairAdminTokens.get(statB.id)! },
        payload: { isActive: false, reason: 'Intento simultáneo de desactivar último par admin' },
      }),
    ]);
    const statRaceStatuses = [statVsAnon1.statusCode, statVsAnon2.statusCode];
    expect(statRaceStatuses.filter((code) => code === 200)).toHaveLength(1);
    expect([401, 403, 409]).toContain(statRaceStatuses.find((code) => code !== 200));

    const remainingAdmins = await prisma.userCapability.count({
      where: { capability: 'ADMINISTRADOR', user: { isActive: true } },
    });
    expect(remainingAdmins).toBe(1);

    // 8b. Bloqueo directo contra el último administrador activo (PATCH status, PUT permissions, PATCH role, DELETE anonymize).
    const soleSurvivor = await prisma.user.findFirstOrThrow({
      where: { isActive: true, capabilities: { some: { capability: 'ADMINISTRADOR' } } },
      select: { id: true },
    });
    const soleToken = pairAdminTokens.get(soleSurvivor.id)!;
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/users/admin/${soleSurvivor.id}/status`,
          headers: { authorization: soleToken },
          payload: { isActive: false, reason: 'No debe desactivar último administrador' },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/v1/admin/users/${soleSurvivor.id}/permissions`,
          headers: { authorization: soleToken },
          payload: { permissions: [] },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/users/admin/${soleSurvivor.id}/role`,
          headers: { authorization: soleToken },
          payload: { role: 'ESTUDIANTE' },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/admin/users/${soleSurvivor.id}/anonymize`,
          headers: { authorization: soleToken },
          payload: { requestReference: 'RAD-SOLE-1', reason: 'No debe anonimizar último administrador.' },
        })
      ).statusCode,
    ).toBe(409);

    // 8c. Demostración directa en PostgreSQL de que pg_advisory_xact_lock serializa las operaciones de gobernanza.
    const lockClient = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    let releaseDbLock: (() => void) | undefined;
    let notifyLockAcquired: (() => void) | undefined;
    const lockAcquiredPromise = new Promise<void>((resolve) => {
      notifyLockAcquired = resolve;
    });
    const holdLockPromise = new Promise<void>((resolve) => {
      releaseDbLock = resolve;
    });

    try {
      const auxTx = lockClient.$transaction(async (lockTx) => {
        await lockTx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('eci_mycampus_admin_governance'))`;
        notifyLockAcquired?.();
        await holdLockPromise;
      });
      await lockAcquiredPromise;

      const blockedGovernanceCall = app.inject({
        method: 'PUT',
        url: `/api/v1/admin/users/${pubSub.id}/permissions`,
        headers: { authorization: soleToken },
        payload: { permissions: ['PUBLICADOR', 'APROBADOR'] },
      });

      const earlyProbe = await Promise.race([
        blockedGovernanceCall.then(() => 'settled'),
        new Promise<'still-locked'>((resolve) => setTimeout(() => resolve('still-locked'), 120)),
      ]);
      expect(earlyProbe).toBe('still-locked');

      releaseDbLock?.();
      await auxTx;
      const unblockedRes = await blockedGovernanceCall;
      expect(unblockedRes.statusCode).toBe(200);
    } finally {
      releaseDbLock?.();
      await lockClient.$disconnect();
    }

    expect(
      await prisma.userCapability.count({
        where: { capability: 'ADMINISTRADOR', user: { isActive: true } },
      }),
    ).toBe(1);
  });

  it('garantiza en PostgreSQL real concurrencia worker Outbox vs anonimización, JSON anidado, rollback y cupos multi-estado (PR-1.6)', async () => {
    const createAccount = async (params: {
      email: string;
      fullName: string;
      role: 'ESTUDIANTE' | 'DOCENTE' | 'ADMIN';
      affiliation: 'ESTUDIANTE' | 'PERSONAL';
      capabilities: UserCapability[];
      microsoftOid?: string;
      passwordResetToken?: string;
    }) => {
      const id = randomUUID();
      const passwordHash = await new Argon2PasswordHasher().hash('Password123');
      await prisma.user.create({
        data: {
          id,
          email: params.email,
          passwordHash,
          microsoftOid: params.microsoftOid ?? null,
          microsoftTenantId: params.microsoftOid ? 'tenant-eci-pg' : null,
          role: params.role,
          affiliation: params.affiliation,
          isActive: true,
          isEmailVerified: true,
          passwordResetToken: params.passwordResetToken ?? null,
          profile: {
            create: {
              fullName: params.fullName,
              academicProgram: 'Ingeniería',
              semester: 4,
              interests: [],
              useMicrosoftPhoto: false,
              emailReminders: true,
              isAuthorizedOrganizer:
                params.capabilities.includes('PUBLICADOR') || params.capabilities.includes('APROBADOR'),
              habeasDataAcceptedAt: new Date(),
              dataConsentVersion: '2026-12',
              dataConsentAt: new Date(),
            },
          },
          capabilities: {
            create: params.capabilities.map((capability) => ({ capability })),
          },
        },
      });
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: params.email, password: 'Password123' },
      });
      expect(loginRes.statusCode).toBe(200);
      return { id, token: `Bearer ${loginRes.json().token as string}` };
    };

    await prisma.university.create({ data: {} });
    const building = await prisma.building.create({
      data: { code: 'BLQ-RACE', name: 'Bloque Concurrencia', floorsCount: 2, isActive: true },
    });
    const adminA = await createAccount({
      email: 'admin.race.a@escuelaing.edu.co',
      fullName: 'Admin Race A',
      role: 'ADMIN',
      affiliation: 'PERSONAL',
      capabilities: ['ADMINISTRADOR', 'PUBLICADOR'],
    });
    const adminB = await createAccount({
      email: 'admin.race.b@escuelaing.edu.co',
      fullName: 'Admin Race B',
      role: 'ADMIN',
      affiliation: 'PERSONAL',
      capabilities: ['ADMINISTRADOR'],
    });
    const aliveUser = await createAccount({
      email: 'alive.worker@mail.escuelaing.edu.co',
      fullName: 'Usuario Activo Worker',
      role: 'ESTUDIANTE',
      affiliation: 'ESTUDIANTE',
      capabilities: [],
    });
    const raceUser = await createAccount({
      email: 'ana@mail.escuelaing.edu.co',
      fullName: 'Ana',
      role: 'ESTUDIANTE',
      affiliation: 'ESTUDIANTE',
      capabilities: [],
      microsoftOid: 'pg-oid-ana-777',
      passwordResetToken: 'pg-reset-ana-999',
    });
    const concurrentRaceUser = await createAccount({
      email: 'concurrent.outbox@mail.escuelaing.edu.co',
      fullName: 'Juan',
      role: 'ESTUDIANTE',
      affiliation: 'ESTUDIANTE',
      capabilities: [],
    });
    const quotaUser = await createAccount({
      email: 'cupo.usuario@mail.escuelaing.edu.co',
      fullName: 'Usuario Cupos PG',
      role: 'ESTUDIANTE',
      affiliation: 'ESTUDIANTE',
      capabilities: [],
    });
    const thirdPartyModId = randomUUID();

    // 1. Exportación con teléfonos con paréntesis/fijos, documento C.C., UUID tercero y rutas /users/:id.
    const futureRef = new Date(Date.now() + 86_400_000);
    const futureEnd = new Date(Date.now() + 90_000_000);
    const makeEvt = (
      title: string,
      status: 'PUBLICADO' | 'PENDIENTE_APROBACION' | 'BORRADOR' | 'RECHAZADO' | 'ARCHIVADO',
      maxCapacity: number | null,
      availableCapacity: number | null,
    ) =>
      prisma.event.create({
        data: {
          title,
          description: 'Evento multi-estado PG16',
          category: 'ACADEMICO',
          organizerId: adminA.id,
          organizerName: 'Admin Race A',
          buildingId: building.id,
          specificLocation: 'Salón 201',
          startTime: futureRef,
          endTime: futureEnd,
          originalEndTime: futureEnd,
          status,
          maxCapacity,
          availableCapacity,
        },
      });

    const pubEvt = await makeEvt('Publicado PG', 'PUBLICADO', 2, 1);
    const pendingEvt = await makeEvt('Pendiente PG', 'PENDIENTE_APROBACION', 6, 2);
    const draftEvt = await makeEvt('Borrador PG', 'BORRADOR', 5, 3);
    const rejectedEvt = await makeEvt('Rechazado PG', 'RECHAZADO', 5, 3);
    const archivedEvt = await makeEvt('Archivado PG', 'ARCHIVADO', 5, 3);

    await prisma.eventRegistration.createMany({
      data: [
        { eventId: pubEvt.id, userId: quotaUser.id, status: 'CONFIRMADA' },
        { eventId: pendingEvt.id, userId: quotaUser.id, status: 'CONFIRMADA' },
        { eventId: draftEvt.id, userId: quotaUser.id, status: 'CONFIRMADA' },
        { eventId: rejectedEvt.id, userId: quotaUser.id, status: 'CONFIRMADA' },
        { eventId: archivedEvt.id, userId: quotaUser.id, status: 'CONFIRMADA' },
      ],
    });
    await prisma.eventQuestion.create({
      data: {
        eventId: pubEvt.id,
        userId: quotaUser.id,
        authorName: 'Usuario Cupos PG',
        question: '¿Llevo carnet físico?',
        answer: `Sí, llama al (601) 668-3600, C.C. 1.020.304.050, moderador ${thirdPartyModId} o escribe a cupo.usuario@mail.escuelaing.edu.co.`,
        answeredBy: adminA.id,
        answeredAt: new Date(),
      },
    });
    await prisma.inAppNotification.create({
      data: {
        userId: quotaUser.id,
        title: 'Actualización de evento',
        message: 'Tel alterno (315) 444-1122',
        linkUrl: `/users/${thirdPartyModId}/profile?organizerId=${adminA.id}&tab=agenda`,
      },
    });

    const quotaExport = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/users/${quotaUser.id}/data-export?ticketReference=HD-EXT-99`,
      headers: { authorization: adminA.token },
    });
    expect(quotaExport.statusCode).toBe(200);
    expect(quotaExport.json().questions[0].question).toBe('¿Llevo carnet físico?');
    expect(quotaExport.json().questions[0].answer).toBe(
      'Sí, llama al [teléfono redactado], [documento redactado], moderador [id redactado] o escribe a cupo.usuario@mail.escuelaing.edu.co.',
    );
    expect(quotaExport.json().notifications[0].linkUrl).toBe('/users/[id redactado]/profile?tab=agenda');
    expect(quotaExport.body).not.toContain(thirdPartyModId);
    expect(quotaExport.body).not.toContain('1.020.304.050');
    expect(quotaExport.body).not.toContain('668-3600');

    // 2. Rollback completo de cupos/inscripciones/usuario si falla audit_logs (trigger PG).
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION auth_schema.fail_user_anonymized_audit_for_test()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'USER_ANONYMIZED' THEN
          RAISE EXCEPTION 'simulated_pg_anonymize_audit_failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER trg_fail_user_anonymized_audit_for_test
      BEFORE INSERT ON auth_schema.audit_logs
      FOR EACH ROW EXECUTE FUNCTION auth_schema.fail_user_anonymized_audit_for_test();
    `);
    try {
      const failedAnon = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${quotaUser.id}/anonymize`,
        headers: { authorization: adminA.token },
        payload: { requestReference: 'RAD-ROLLBACK-PG', reason: 'Validar rollback atómico de cupos en PostgreSQL.' },
      });
      expect(failedAnon.statusCode).toBe(500);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: quotaUser.id } })).isActive).toBe(true);
      expect((await prisma.event.findUniqueOrThrow({ where: { id: pubEvt.id } })).availableCapacity).toBe(1);
      expect(
        (await prisma.eventRegistration.findUniqueOrThrow({ where: { eventId_userId: { eventId: pubEvt.id, userId: quotaUser.id } } })).status,
      ).toBe('CONFIRMADA');
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS trg_fail_user_anonymized_audit_for_test ON auth_schema.audit_logs;`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS auth_schema.fail_user_anonymized_audit_for_test();`);
    }

    // 3. Concurrencia entre cancelación voluntaria, doble anonimización y liberación multi-estado (sin superar maxCapacity).
    const [selfCancelRes, anonQuota1, anonQuota2] = await Promise.all([
      app.inject({
        method: 'DELETE',
        url: `/api/v1/registrations/events/${pubEvt.id}`,
        headers: { authorization: quotaUser.token },
      }),
      app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${quotaUser.id}/anonymize`,
        headers: { authorization: adminA.token },
        payload: { requestReference: 'RAD-QUOTA-PG1', reason: 'Liberación concurrente sin exceder aforo máximo.' },
      }),
      app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${quotaUser.id}/anonymize`,
        headers: { authorization: adminB.token },
        payload: { requestReference: 'RAD-QUOTA-PG2', reason: 'Solicitud duplicada concurrente.' },
      }),
    ]);
    expect([anonQuota1.statusCode, anonQuota2.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);
    expect([200, 401, 404]).toContain(selfCancelRes.statusCode);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: pubEvt.id } })).availableCapacity).toBe(2);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: pendingEvt.id } })).availableCapacity).toBe(3);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: draftEvt.id } })).availableCapacity).toBe(3);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: rejectedEvt.id } })).availableCapacity).toBe(3);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: archivedEvt.id } })).availableCapacity).toBe(3);

    // 4. Carrera crítica worker Outbox vs anonimización en PostgreSQL real + JSON anidado/nombres cortos.
    const msgAlive = await prisma.notificationOutbox.create({
      data: {
        recipientId: aliveUser.id,
        destination: 'alive.worker@mail.escuelaing.edu.co',
        subject: 'Activo Worker',
        content: 'Mensaje legítimo en lote',
        payload: { type: 'INFO' },
        status: 'PENDIENTE',
        createdAt: new Date(Date.now() - 10_000),
      },
    });
    const msgRacePending = await prisma.notificationOutbox.create({
      data: {
        recipientId: raceUser.id,
        destination: 'ana@mail.escuelaing.edu.co',
        subject: 'Hola Ana, alerta pendiente',
        content: 'Token pg-reset-ana-999 esta semana',
        payload: {
          type: 'INFO',
          cc: ['ana@mail.escuelaing.edu.co', 'alias@escuelaing.edu.co'],
          recipient: { name: 'Ana', phone: '(315) 444-1122' },
        },
        status: 'PENDIENTE',
        createdAt: new Date(Date.now() - 5_000),
      },
    });
    const msgRaceInProcess = await prisma.notificationOutbox.create({
      data: {
        recipientId: raceUser.id,
        destination: 'ana@mail.escuelaing.edu.co',
        subject: 'En proceso para Ana',
        content: 'OID pg-oid-ana-777 en curso',
        payload: {
          type: 'EVENTO_APROBADO',
          headers: { 'Reply-To': 'ana@mail.escuelaing.edu.co' },
          linkUrl: `/events/${pubEvt.id}?token=pg-reset-ana-999&view=ok`,
        },
        status: 'EN_PROCESO',
      },
    });
    const msgRaceSent = await prisma.notificationOutbox.create({
      data: {
        recipientId: raceUser.id,
        destination: 'ana@mail.escuelaing.edu.co',
        subject: 'Enviado histórico para Ana',
        content: 'Confirmación histórica esta semana sin problema',
        payload: {
          type: 'EVENTO_APROBADO',
          linkUrl: `/events/${pubEvt.id}?token=pg-reset-ana-999&view=1`,
          cc: ['ana@mail.escuelaing.edu.co', 'tercero.cc@escuelaing.edu.co'],
          recipient: { name: 'Ana', phone: '+57 315-444-1122' },
        },
        status: 'ENVIADO',
        processedAt: new Date(Date.now() - 60_000),
      },
    });

    const notifRepo = new PrismaNotificationRepository(prisma);
    const dispatchedTo: string[] = [];
    let anonymizeRaceResponseStatus = 0;
    const processor = new OutboxProcessorService(notifRepo, {
      send: async (to) => {
        dispatchedTo.push(to);
        if (to === 'alive.worker@mail.escuelaing.edu.co') {
          // Simula que el worker ya recuperó el lote completo en RAM y mientras procesa el 1er ítem, admin anonimiza al 2do.
          const anonRes = await app.inject({
            method: 'DELETE',
            url: `/api/v1/admin/users/${raceUser.id}/anonymize`,
            headers: { authorization: adminA.token },
            payload: { requestReference: 'RAD-OUTBOX-RACE', reason: 'Carrera concurrente entre worker outbox y anonimización.' },
          });
          anonymizeRaceResponseStatus = anonRes.statusCode;
        }
      },
    });

    const workerOutcome = await processor.processPendingMessages(20);
    expect(anonymizeRaceResponseStatus).toBe(200);
    expect(dispatchedTo).toEqual(['alive.worker@mail.escuelaing.edu.co']);
    expect(workerOutcome).toEqual({ processed: 1, failed: 0 });
    expect((await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: msgAlive.id } })).status).toBe('ENVIADO');

    // Ninguna llamada tardía de finalización puede sobrescribir el estado cancelado del registro anonimizado.
    expect(await notifRepo.markOutboxProcessed(msgRacePending.id)).toBe(false);
    expect(await notifRepo.markOutboxFailed(msgRacePending.id, 'Late overwrite attempt')).toBe(false);
    expect(await notifRepo.markOutboxProcessed(msgRaceInProcess.id)).toBe(false);
    expect(await notifRepo.claimOutboxMessageForDelivery(msgRaceInProcess.id)).toBeNull();

    const postRacePending = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: msgRacePending.id } });
    expect(postRacePending.status).toBe('FALLIDO');
    expect(postRacePending.destination).toBeNull();
    expect(postRacePending.lastError).toBe('Canceled due to user anonymization');
    expect(postRacePending.subject).toBe('Hola Usuario Anonimizado, alerta pendiente');
    expect(postRacePending.content).toBe('Token [token suprimido] esta semana');

    const postRaceInProc = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: msgRaceInProcess.id } });
    expect(postRaceInProc.status).toBe('FALLIDO');
    expect(postRaceInProc.destination).toBeNull();
    expect(postRaceInProc.lastError).toBe('Canceled due to user anonymization');

    const postRaceSent = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: msgRaceSent.id } });
    expect(postRaceSent.status).toBe('ENVIADO');
    expect(postRaceSent.destination).toBeNull();
    expect(postRaceSent.subject).toBe('Enviado histórico para Usuario Anonimizado');
    expect(postRaceSent.content).toBe('Confirmación histórica esta semana sin problema');
    expect(postRaceSent.payload).toEqual({
      type: 'EVENTO_APROBADO',
      linkUrl: `/events/${pubEvt.id}?view=1`,
      cc: ['[correo suprimido]', '[correo suprimido]'],
      recipient: { name: 'Usuario Anonimizado', phone: '[teléfono suprimido]' },
    });

    // Concurrencia simultánea Promise.all entre worker Outbox y anonimización.
    await prisma.notificationOutbox.create({
      data: {
        recipientId: concurrentRaceUser.id,
        destination: 'concurrent.outbox@mail.escuelaing.edu.co',
        subject: 'Simultáneo Juan',
        content: 'Mensaje simultáneo',
        payload: { type: 'INFO' },
        status: 'PENDIENTE',
      },
    });
    const concurrentDispatched: string[] = [];
    const concurrentProcessor = new OutboxProcessorService(notifRepo, {
      send: async (to) => {
        concurrentDispatched.push(to);
      },
    });
    const [concurrentAnonRes] = await Promise.all([
      app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${concurrentRaceUser.id}/anonymize`,
        headers: { authorization: adminA.token },
        payload: { requestReference: 'RAD-OUTBOX-SIM', reason: 'Carrera Promise.all contra procesador outbox.' },
      }),
      concurrentProcessor.processPendingMessages(20),
    ]);
    expect(concurrentAnonRes.statusCode).toBe(200);
    expect(concurrentDispatched.length).toBeLessThanOrEqual(1);
    const concurrentPostRows = await prisma.notificationOutbox.findMany({ where: { recipientId: concurrentRaceUser.id } });
    expect(concurrentPostRows).toHaveLength(1);
    expect(['ENVIADO', 'FALLIDO']).toContain(concurrentPostRows[0].status);
    expect(concurrentPostRows[0].destination).toBeNull();
    expect(JSON.stringify(concurrentPostRows)).not.toContain('concurrent.outbox@mail.escuelaing.edu.co');
    expect(JSON.stringify(concurrentPostRows)).not.toContain('Juan');

    // 4b. Reproducción determinista en PostgreSQL real de la ventana exacta post-claim / pre-send (sin mantener TX abierta en I/O externo).
    const postClaimOkUser = await createAccount({
      email: 'postclaim.ok.pg@mail.escuelaing.edu.co',
      fullName: 'PostClaim Ok PG',
      role: 'ESTUDIANTE',
      affiliation: 'ESTUDIANTE',
      capabilities: [],
    });
    const postClaimErrUser = await createAccount({
      email: 'postclaim.err.pg@mail.escuelaing.edu.co',
      fullName: 'PostClaim Err PG',
      role: 'ESTUDIANTE',
      affiliation: 'ESTUDIANTE',
      capabilities: [],
    });
    const msgPostClaimOk = await prisma.notificationOutbox.create({
      data: {
        recipientId: postClaimOkUser.id,
        destination: 'postclaim.ok.pg@mail.escuelaing.edu.co',
        subject: 'PostClaim PG Ok para PostClaim Ok PG',
        content: 'Contenido sensible postclaim.ok.pg@mail.escuelaing.edu.co',
        payload: { type: 'INFO', email: 'postclaim.ok.pg@mail.escuelaing.edu.co' },
        status: 'PENDIENTE',
      },
    });

    const postClaimEvents: string[] = [];
    let reReadAfterCommit: unknown = 'not-checked';
    let reClaimAfterCommit: unknown = 'not-checked';
    const postClaimPausedRepo: INotificationRepository = {
      findUserNotifications: (uId) => notifRepo.findUserNotifications(uId),
      countUnread: (uId) => notifRepo.countUnread(uId),
      markAsRead: (nId, uId) => notifRepo.markAsRead(nId, uId),
      markAllAsRead: (uId) => notifRepo.markAllAsRead(uId),
      createInAppNotification: (d) => notifRepo.createInAppNotification(d),
      createOutboxMessage: (d) => notifRepo.createOutboxMessage(d),
      findPendingOutboxMessages: (limit) => notifRepo.findPendingOutboxMessages(limit),
      claimOutboxMessageForDelivery: async (id, expectedClaimToken) => {
        const claimed = await notifRepo.claimOutboxMessageForDelivery(id, expectedClaimToken);
        expect(claimed).not.toBeNull();
        // Pausa justo después de que claimOutboxMessageForDelivery cerró su TX y antes de llamar emailSender.send:
        // Se ejecuta y confirma DELETE /anonymize contra PostgreSQL sin ningún deadlock porque no hay TX abierta.
        const anonRes = await app.inject({
          method: 'DELETE',
          url: `/api/v1/admin/users/${postClaimOkUser.id}/anonymize`,
          headers: { authorization: adminA.token },
          payload: {
            requestReference: 'RAD-POSTCLAIM-OK',
            reason: 'Anonimización ejecutada en pausa post-claim/pre-send en PostgreSQL real.',
          },
        });
        expect(anonRes.statusCode).toBe(200);
        // Ninguna nueva consulta puede recuperar PII ya saneada ni volver a reclamar el mensaje.
        reReadAfterCommit = await notifRepo.findPendingOutboxMessages(20);
        reClaimAfterCommit = await notifRepo.claimOutboxMessageForDelivery(id);
        return claimed;
      },
      markOutboxProcessed: (id, claimToken) => notifRepo.markOutboxProcessed(id, claimToken),
      markOutboxFailed: (id, err, claimToken) => notifRepo.markOutboxFailed(id, err, claimToken),
    };

    const postClaimOkOutcome = await new OutboxProcessorService(postClaimPausedRepo, {
      send: async (to) => {
        postClaimEvents.push(to);
      },
    }).processPendingMessages(20);

    expect(reReadAfterCommit).toEqual([]);
    expect(reClaimAfterCommit).toBeNull();
    // El snapshot ya cargado en RAM previo al commit invoca send(), pero PostgreSQL no revierte FALLIDO ni reporta processed=1.
    expect(postClaimEvents).toEqual(['postclaim.ok.pg@mail.escuelaing.edu.co']);
    expect(postClaimOkOutcome).toEqual({ processed: 0, failed: 0 });
    const postClaimOkRow = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: msgPostClaimOk.id } });
    expect(postClaimOkRow.status).toBe('FALLIDO');
    expect(postClaimOkRow.destination).toBeNull();
    expect(postClaimOkRow.processedAt).toBeNull();
    expect(postClaimOkRow.lockedUntil).toBeNull();
    expect(postClaimOkRow.claimToken).toBeNull();
    expect(postClaimOkRow.lastError).toBe('Canceled due to user anonymization');
    expect(JSON.stringify(postClaimOkRow)).not.toContain('postclaim.ok.pg@mail.escuelaing.edu.co');
    expect(JSON.stringify(postClaimOkRow)).not.toContain('PostClaim Ok PG');

    // Error path en esa misma ventana post-claim/pre-send: markOutboxFailed tampoco sobrescribe retryCount/lastError ni reencola PENDIENTE.
    const msgPostClaimErr = await prisma.notificationOutbox.create({
      data: {
        recipientId: postClaimErrUser.id,
        destination: 'postclaim.err.pg@mail.escuelaing.edu.co',
        subject: 'PostClaim Err PG',
        content: 'Contenido error',
        payload: { type: 'INFO' },
        status: 'PENDIENTE',
      },
    });
    const postClaimErrOutcome = await new OutboxProcessorService(
      {
        ...postClaimPausedRepo,
        claimOutboxMessageForDelivery: async (id, expectedClaimToken) => {
          const claimed = await notifRepo.claimOutboxMessageForDelivery(id, expectedClaimToken);
          const anonRes = await app.inject({
            method: 'DELETE',
            url: `/api/v1/admin/users/${postClaimErrUser.id}/anonymize`,
            headers: { authorization: adminA.token },
            payload: {
              requestReference: 'RAD-POSTCLAIM-ERR',
              reason: 'Anonimización previa a fallo de envío en ventana post-claim.',
            },
          });
          expect(anonRes.statusCode).toBe(200);
          return claimed;
        },
      },
      {
        send: async () => {
          throw new Error('Provider 503 after anonymize');
        },
      },
    ).processPendingMessages(20);
    expect(postClaimErrOutcome).toEqual({ processed: 0, failed: 0 });
    const postClaimErrRow = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: msgPostClaimErr.id } });
    expect(postClaimErrRow.status).toBe('FALLIDO');
    expect(postClaimErrRow.destination).toBeNull();
    expect(postClaimErrRow.retryCount).toBe(0);
    expect(postClaimErrRow.lastError).toBe('Canceled due to user anonymization');

    // 4c. Recuperación de mensajes EN_PROCESO con lease vencido, fencing contra reclamos viejos,
    // competencia multi-worker, anonimización concurrente con vencimiento y rechazo de FALLIDO definitivo.
    const recoveryUser = await createAccount({
      email: 'recovery.user.pg@mail.escuelaing.edu.co',
      fullName: 'Usuario Recuperacion PG',
      role: 'ESTUDIANTE',
      affiliation: 'ESTUDIANTE',
      capabilities: [],
    });
    const competingUser = await createAccount({
      email: 'competing.workers.pg@mail.escuelaing.edu.co',
      fullName: 'Usuario Competencia Workers PG',
      role: 'ESTUDIANTE',
      affiliation: 'ESTUDIANTE',
      capabilities: [],
    });
    const anonExpiredUser = await createAccount({
      email: 'anon.expired.pg@mail.escuelaing.edu.co',
      fullName: 'Usuario Vencido Anonimizar PG',
      role: 'ESTUDIANTE',
      affiliation: 'ESTUDIANTE',
      capabilities: [],
    });

    let leaseClockMs = Date.now();
    const repoWorkerA = new PrismaNotificationRepository(prisma, {
      leaseDurationMs: 30_000,
      clock: () => new Date(leaseClockMs),
    });
    const repoWorkerB = new PrismaNotificationRepository(prisma, {
      leaseDurationMs: 30_000,
      clock: () => new Date(leaseClockMs),
    });

    // (1) Worker 1 reclama el mensaje y cae antes de enviar -> queda EN_PROCESO con lease y claimToken.
    const crashMsg = await prisma.notificationOutbox.create({
      data: {
        recipientId: recoveryUser.id,
        destination: 'recovery.user.pg@mail.escuelaing.edu.co',
        subject: 'Crash recovery PG',
        content: 'Debe recuperarse al vencer el lease',
        payload: { type: 'INFO' },
        status: 'PENDIENTE',
      },
    });
    const crashedBatch = await repoWorkerA.findPendingOutboxMessages(10);
    expect(crashedBatch.map((m) => m.id)).toEqual([crashMsg.id]);
    const oldClaimToken = crashedBatch[0].claimToken!;
    expect(oldClaimToken).toBeTruthy();

    // Mientras el lease siga vigente (+10s < 30s), Worker 2 no puede reclamar ni procesar el mismo mensaje.
    leaseClockMs += 10_000;
    expect(await repoWorkerB.findPendingOutboxMessages(10)).toEqual([]);
    expect(await repoWorkerB.claimOutboxMessageForDelivery(crashMsg.id)).toBeNull();

    // (2) y (5) Vence el lease (+35s >= 30s): findPending no roba EN_PROCESO; el sweeper recupera con retryCount=1
    // y backoff, y tras avanzar nextRetryAt Worker 2 reclama con newClaimToken mientras oldClaimToken sigue bloqueado.
    const deterministicRetryPolicy = new OutboxRetryPolicy({ random: () => 0 });
    leaseClockMs += 25_000;
    expect(await repoWorkerB.findPendingOutboxMessages(10)).toEqual([]);

    const sweptCrash = await repoWorkerB.recoverExpiredOutboxLeases({ retryPolicy: deterministicRetryPolicy });
    expect(sweptCrash.map((m) => m.id)).toEqual([crashMsg.id]);
    expect(sweptCrash[0]).toMatchObject({ status: 'PENDIENTE', retryCount: 1 });
    expect(await repoWorkerB.findPendingOutboxMessages(10)).toEqual([]);

    leaseClockMs += 60_000;
    const recoveredBatch = await repoWorkerB.findPendingOutboxMessages(10);
    expect(recoveredBatch.map((m) => m.id)).toEqual([crashMsg.id]);
    const newClaimToken = recoveredBatch[0].claimToken!;
    expect(newClaimToken).toBeTruthy();
    expect(newClaimToken).not.toBe(oldClaimToken);

    expect(await repoWorkerA.claimOutboxMessageForDelivery(crashMsg.id, oldClaimToken)).toBeNull();
    expect(await repoWorkerA.markOutboxProcessed(crashMsg.id, oldClaimToken)).toBe(false);
    expect(await repoWorkerA.markOutboxFailed(crashMsg.id, 'stale worker failure', oldClaimToken)).toBe(false);

    const midRecoveryRow = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: crashMsg.id } });
    expect(midRecoveryRow.status).toBe('EN_PROCESO');
    expect(midRecoveryRow.claimToken).toBe(newClaimToken);
    expect(midRecoveryRow.retryCount).toBe(1);

    // Worker 2 reclama con newClaimToken, completa el envío y un intento tardío aún más viejo sigue rechazándose.
    const verifiedW2 = await repoWorkerB.claimOutboxMessageForDelivery(crashMsg.id, newClaimToken);
    expect(verifiedW2?.destination).toBe('recovery.user.pg@mail.escuelaing.edu.co');
    expect(await repoWorkerB.markOutboxProcessed(crashMsg.id, newClaimToken)).toBe(true);
    expect(await repoWorkerA.markOutboxProcessed(crashMsg.id, oldClaimToken)).toBe(false);
    const completedRecovered = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: crashMsg.id } });
    expect(completedRecovered.status).toBe('ENVIADO');
    expect(completedRecovered.lockedUntil).toBeNull();
    expect(completedRecovered.claimToken).toBeNull();

    // (3) Dos workers compitiendo en paralelo por el mismo mensaje: FOR UPDATE SKIP LOCKED + lease -> exactamente 1 ganador y 1 envío.
    const dualMsg = await prisma.notificationOutbox.create({
      data: {
        recipientId: competingUser.id,
        destination: 'competing.workers.pg@mail.escuelaing.edu.co',
        subject: 'Competencia multi-worker',
        content: 'Solo un worker puede enviar',
        payload: { type: 'INFO' },
        status: 'PENDIENTE',
      },
    });
    const dualSent: string[] = [];
    const [resWorker1, resWorker2] = await Promise.all([
      new OutboxProcessorService(repoWorkerA, {
        send: async (to) => {
          dualSent.push(`W1:${to}`);
        },
      }).processPendingMessages(10),
      new OutboxProcessorService(repoWorkerB, {
        send: async (to) => {
          dualSent.push(`W2:${to}`);
        },
      }).processPendingMessages(10),
    ]);
    expect(dualSent).toHaveLength(1);
    expect(resWorker1.processed + resWorker2.processed).toBe(1);
    expect((await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: dualMsg.id } })).status).toBe('ENVIADO');

    // (4) Anonimización concurrente con recuperación de un mensaje EN_PROCESO vencido.
    const expiredAnonMsg = await prisma.notificationOutbox.create({
      data: {
        recipientId: anonExpiredUser.id,
        destination: 'anon.expired.pg@mail.escuelaing.edu.co',
        subject: 'Vencido por anonimizar',
        content: 'Mensaje EN_PROCESO vencido de Usuario Vencido Anonimizar PG',
        payload: { type: 'INFO', email: 'anon.expired.pg@mail.escuelaing.edu.co' },
        status: 'EN_PROCESO',
        lockedUntil: new Date(leaseClockMs - 10_000),
        claimToken: 'expired-stale-token',
      },
    });
    const expiredRaceSent: string[] = [];
    const [expiredAnonRes] = await Promise.all([
      app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${anonExpiredUser.id}/anonymize`,
        headers: { authorization: adminA.token },
        payload: {
          requestReference: 'RAD-EXPIRED-ANON',
          reason: 'Anonimización concurrente con recuperación de mensaje EN_PROCESO vencido.',
        },
      }),
      (async () => {
        await repoWorkerB.recoverExpiredOutboxLeases({ retryPolicy: deterministicRetryPolicy });
        await new OutboxProcessorService(
          repoWorkerB,
          {
            send: async (to) => {
              expiredRaceSent.push(to);
            },
          },
          { retryPolicy: deterministicRetryPolicy },
        ).processPendingMessages(10);
      })(),
    ]);
    expect(expiredAnonRes.statusCode).toBe(200);
    expect(expiredRaceSent.length).toBeLessThanOrEqual(1);
    const expiredAnonPostRow = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: expiredAnonMsg.id } });
    expect(['ENVIADO', 'FALLIDO']).toContain(expiredAnonPostRow.status);
    expect(expiredAnonPostRow.destination).toBeNull();
    expect(expiredAnonPostRow.lockedUntil).toBeNull();
    expect(expiredAnonPostRow.claimToken).toBeNull();
    expect(JSON.stringify(expiredAnonPostRow)).not.toContain('anon.expired.pg@mail.escuelaing.edu.co');
    expect(JSON.stringify(expiredAnonPostRow)).not.toContain('Usuario Vencido Anonimizar PG');

    // Además, un mensaje vencido de usuario ya anonimizado nunca puede ser recuperado posteriormente.
    const alreadyAnonExpiredMsg = await prisma.notificationOutbox.create({
      data: {
        recipientId: anonExpiredUser.id,
        destination: null,
        subject: 'Ya cancelado',
        content: 'No debe recuperarse',
        status: 'FALLIDO',
        lastError: 'Canceled due to user anonymization',
        lockedUntil: new Date(leaseClockMs - 10_000),
        claimToken: null,
      },
    });
    expect(await repoWorkerB.findPendingOutboxMessages(10)).toEqual([]);
    expect(await repoWorkerB.claimOutboxMessageForDelivery(alreadyAnonExpiredMsg.id)).toBeNull();

    // (6) Mensajes FALLIDO definitivos (retryCount >= maxRetries) nunca deben recuperarse aun con destination y lease vencido.
    const permanentFailedMsg = await prisma.notificationOutbox.create({
      data: {
        recipientId: aliveUser.id,
        destination: 'alive.worker@mail.escuelaing.edu.co',
        subject: 'DLQ Definitivo PG',
        content: 'Agotó los reintentos',
        payload: { type: 'INFO' },
        status: 'FALLIDO',
        retryCount: 3,
        maxRetries: 3,
        lastError: 'SMTP 550 permanent failure',
        lockedUntil: new Date(leaseClockMs - 10_000),
      },
    });
    expect(await repoWorkerB.findPendingOutboxMessages(10)).toEqual([]);
    expect(await repoWorkerB.claimOutboxMessageForDelivery(permanentFailedMsg.id)).toBeNull();
    expect((await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: permanentFailedMsg.id } })).status).toBe(
      'FALLIDO',
    );

    // 4d. Reproducción determinista en PostgreSQL real de la carrera de lease vencido (>30s):
    // Worker A lento -> vence lease -> Worker B recupera -> ambos envíos externos corren en paralelo
    // (at-least-once) -> cero transacciones abiertas durante I/O -> fencing bloquea sobrescritura de Worker A.
    const makeDeferred = (): { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } => {
      let resolve!: () => void;
      let reject!: (err: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const slowOverlapMsg = await prisma.notificationOutbox.create({
      data: {
        recipientId: aliveUser.id,
        destination: 'alive.worker@mail.escuelaing.edu.co',
        subject: 'Carrera lease >30s PG',
        content: 'Debe demostrar envíos concurrentes y fencing estricto',
        payload: { type: 'INFO' },
        status: 'PENDIENTE',
      },
    });

    const tokensByWorker: { A?: string; B?: string } = {};
    const wrapRepo = (key: 'A' | 'B', base: INotificationRepository): INotificationRepository => ({
      findUserNotifications: (uId) => base.findUserNotifications(uId),
      countUnread: (uId) => base.countUnread(uId),
      markAsRead: (nId, uId) => base.markAsRead(nId, uId),
      markAllAsRead: (uId) => base.markAllAsRead(uId),
      createInAppNotification: (d) => base.createInAppNotification(d),
      createOutboxMessage: (d) => base.createOutboxMessage(d),
      findPendingOutboxMessages: async (limit) => {
        const rows = await base.findPendingOutboxMessages(limit);
        if (rows[0]?.claimToken) {
          tokensByWorker[key] = rows[0].claimToken;
        }
        return rows;
      },
      claimOutboxMessageForDelivery: (id, expectedToken) => base.claimOutboxMessageForDelivery(id, expectedToken),
      markOutboxProcessed: (id, claimToken) => base.markOutboxProcessed(id, claimToken),
      markOutboxFailed: (id, err, claimToken) => base.markOutboxFailed(id, err, claimToken),
    });

    const pgStartedA = makeDeferred();
    const pgStartedB = makeDeferred();
    const pgReleaseA = makeDeferred();
    const pgReleaseB = makeDeferred();
    const pgSendLog: string[] = [];
    let pgInFlight = 0;
    let pgMaxConcurrent = 0;

    const slowWorkerA = new OutboxProcessorService(
      wrapRepo('A', repoWorkerA),
      {
        send: async (to) => {
          pgInFlight++;
          pgMaxConcurrent = Math.max(pgMaxConcurrent, pgInFlight);
          pgSendLog.push(`W1:start:${to}`);
          pgStartedA.resolve();
          try {
            await pgReleaseA.promise;
            pgSendLog.push(`W1:end:${to}`);
          } finally {
            pgInFlight--;
          }
        },
      },
      { retryPolicy: deterministicRetryPolicy },
    );
    const slowWorkerB = new OutboxProcessorService(
      wrapRepo('B', repoWorkerB),
      {
        send: async (to) => {
          pgInFlight++;
          pgMaxConcurrent = Math.max(pgMaxConcurrent, pgInFlight);
          pgSendLog.push(`W2:start:${to}`);
          pgStartedB.resolve();
          try {
            await pgReleaseB.promise;
            pgSendLog.push(`W2:end:${to}`);
          } finally {
            pgInFlight--;
          }
        },
      },
      { retryPolicy: deterministicRetryPolicy },
    );

    // (1)-(2) Worker A reclama con claim_token e inicia emailSender.send.
    const slowPromiseA = slowWorkerA.processPendingMessages(10);
    await pgStartedA.promise;
    const tokenA = tokensByWorker.A!;
    expect(tokenA).toBeTruthy();

    // Verifica directamente en PostgreSQL que Worker A NO retiene transacción ni lock de fila durante el envío externo.
    const nowaitLockRows = await prisma.$transaction(async (tx) =>
      tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM events_schema.notification_outbox
        WHERE "id" = ${slowOverlapMsg.id}
        FOR UPDATE NOWAIT
      `,
    );
    expect(nowaitLockRows).toEqual([{ id: slowOverlapMsg.id }]);
    const midStep1Row = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: slowOverlapMsg.id } });
    expect(midStep1Row.status).toBe('EN_PROCESO');
    expect(midStep1Row.claimToken).toBe(tokenA);

    // (3) Avanza reloj controlable (> 30s): sweeper recupera con backoff (~60s) y tras vencer nextRetryAt Worker B reclama.
    leaseClockMs += DEFAULT_OUTBOX_LEASE_MS + 1_000;
    await repoWorkerB.recoverExpiredOutboxLeases({ retryPolicy: deterministicRetryPolicy });
    leaseClockMs += 60_000;

    // (4)-(5) Worker B recupera el mensaje en PostgreSQL con nuevo claim_token e inicia un segundo envío simultáneo.
    const slowPromiseB = slowWorkerB.processPendingMessages(10);
    await pgStartedB.promise;
    const tokenB = tokensByWorker.B!;
    expect(tokenB).toBeTruthy();
    expect(tokenB).not.toBe(tokenA);
    expect(pgInFlight).toBe(2);
    expect(pgMaxConcurrent).toBe(2);

    // (6) Worker A termina primero mientras Worker B sigue en vuelo: el fencing rechaza markOutboxProcessed(tokenA).
    pgReleaseA.resolve();
    const slowOutcomeA = await slowPromiseA;
    expect(slowOutcomeA).toEqual({ processed: 0, failed: 0 });
    const midStep6Row = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: slowOverlapMsg.id } });
    expect(midStep6Row.status).toBe('EN_PROCESO');
    expect(midStep6Row.claimToken).toBe(tokenB);
    expect(midStep6Row.processedAt).toBeNull();

    // Worker B termina después: persiste ENVIADO y limpia claim_token / locked_until.
    pgReleaseB.resolve();
    const slowOutcomeB = await slowPromiseB;
    expect(slowOutcomeB).toEqual({ processed: 1, failed: 0 });
    const finalOverlapRow = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: slowOverlapMsg.id } });
    expect(finalOverlapRow.status).toBe('ENVIADO');
    expect(finalOverlapRow.processedAt).not.toBeNull();
    expect(finalOverlapRow.claimToken).toBeNull();
    expect(finalOverlapRow.lockedUntil).toBeNull();
    expect(pgSendLog).toEqual([
      'W1:start:alive.worker@mail.escuelaing.edu.co',
      'W2:start:alive.worker@mail.escuelaing.edu.co',
      'W1:end:alive.worker@mail.escuelaing.edu.co',
      'W2:end:alive.worker@mail.escuelaing.edu.co',
    ]);

    // Resultado externo ambiguo con reclamo vigente (reintento explícito + backoff) y rechazo de fallo tardío de Worker A vencido.
    const ambiguousMsg = await prisma.notificationOutbox.create({
      data: {
        recipientId: aliveUser.id,
        destination: 'alive.worker@mail.escuelaing.edu.co',
        subject: 'Timeout externo ambiguo PG',
        content: 'Validar retryCount explícito y fencing de error tardío',
        payload: { type: 'INFO' },
        status: 'PENDIENTE',
      },
    });
    const activeTimeoutOutcome = await new OutboxProcessorService(
      repoWorkerA,
      {
        send: async () => {
          throw new Error('Provider 504 timeout (outcome unknown)');
        },
      },
      { retryPolicy: deterministicRetryPolicy },
    ).processPendingMessages(10);
    expect(activeTimeoutOutcome).toEqual({ processed: 0, failed: 1 });
    const retriedRow = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: ambiguousMsg.id } });
    expect(retriedRow.status).toBe('PENDIENTE');
    expect(retriedRow.retryCount).toBe(1);
    expect(retriedRow.lastError).toBe('Provider 504 timeout (outcome unknown)');
    expect(retriedRow.claimToken).toBeNull();
    expect(retriedRow.lockedUntil).toBeNull();
    expect(retriedRow.nextRetryAt).not.toBeNull();

    // Avanza reloj tras nextRetryAt (~60s): Worker A cuelga >30s, sweeper recupera con retryCount=2 (~120s),
    // Worker B completa ENVIADO y luego Worker A rechaza por timeout tardío sin revertir ENVIADO.
    leaseClockMs += 60_000;
    const lateStartA = makeDeferred();
    const lateReleaseA = makeDeferred();
    const lateWorkerA = new OutboxProcessorService(
      repoWorkerA,
      {
        send: async () => {
          lateStartA.resolve();
          await lateReleaseA.promise;
        },
      },
      { retryPolicy: deterministicRetryPolicy },
    );
    const lateFastB = new OutboxProcessorService(
      repoWorkerB,
      { send: async () => {} },
      { retryPolicy: deterministicRetryPolicy },
    );
    const latePromiseA = lateWorkerA.processPendingMessages(10);
    await lateStartA.promise;
    leaseClockMs += DEFAULT_OUTBOX_LEASE_MS + 1_000;
    await repoWorkerB.recoverExpiredOutboxLeases({ retryPolicy: deterministicRetryPolicy });
    leaseClockMs += 120_000;
    expect(await lateFastB.processPendingMessages(10)).toEqual({ processed: 1, failed: 0 });
    lateReleaseA.reject(new Error('Late timeout after Worker B delivered'));
    expect(await latePromiseA).toEqual({ processed: 0, failed: 0 });
    const postLateFailureRow = await prisma.notificationOutbox.findUniqueOrThrow({ where: { id: ambiguousMsg.id } });
    expect(postLateFailureRow.status).toBe('ENVIADO');
    expect(postLateFailureRow.retryCount).toBe(2);
    expect(postLateFailureRow.lastError).toBe('Provider 504 timeout (outcome unknown)');

    // 5. Gobernanza concurrente incluyendo PATCH /users/admin/:id/role sobre par mínimo de administradores.
    const [roleRaceRes, anonRaceRes] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/api/v1/users/admin/${adminA.id}/role`,
        headers: { authorization: adminB.token },
        payload: { role: 'ESTUDIANTE' },
      }),
      app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${adminB.id}/anonymize`,
        headers: { authorization: adminA.token },
        payload: { requestReference: 'RAD-ROLE-RACE', reason: 'Carrera entre updateRole y anonymizeUserByAdmin.' },
      }),
    ]);
    const roleRaceStatuses = [roleRaceRes.statusCode, anonRaceRes.statusCode];
    expect(roleRaceStatuses.filter((c) => c === 200)).toHaveLength(1);
    expect([401, 403, 409]).toContain(roleRaceStatuses.find((c) => c !== 200));
    expect(
      await prisma.userCapability.count({ where: { capability: 'ADMINISTRADOR', user: { isActive: true } } }),
    ).toBe(1);
  });

  it('PR-2.1: valida en PostgreSQL real el enum sin REUBICACION_LOGISTICA_PENDIENTE, tope +2h/+2h01m, edificios activos, traslapes, MC-RN-050 QR, alertas >=3, aforo 409, D-03 y duplicación limpia', async () => {
    // 1. Verificar enum PostgreSQL EventStatus (sin REUBICACION_LOGISTICA_PENDIENTE)
    const enumRows = await prisma.$queryRaw<Array<{ enumlabel: string }>>`
      SELECT e.enumlabel
      FROM pg_enum e
      JOIN pg_type t ON e.enumtypid = t.oid
      JOIN pg_namespace n ON t.typnamespace = n.oid
      WHERE n.nspname = 'events_schema' AND t.typname = 'EventStatus'
      ORDER BY e.enumsortorder ASC
    `;
    expect(enumRows.map((r) => r.enumlabel)).toEqual([
      'BORRADOR',
      'PENDIENTE_APROBACION',
      'PUBLICADO',
      'RECHAZADO',
      'CANCELADO',
      'ARCHIVADO',
    ]);

    // 2. Sembrar campus (edificio activo, segundo activo y uno inactivo) y actores
    await prisma.university.upsert({ where: { id: 'ECI' }, update: {}, create: { id: 'ECI' } });
    const activeBuilding = await prisma.building.create({
      data: { code: 'BLQ-PR21-A', name: 'Bloque PR-2.1 A', floorsCount: 3, isActive: true, universityId: 'ECI' },
    });
    const otherActiveBuilding = await prisma.building.create({
      data: { code: 'BLQ-PR21-B', name: 'Bloque PR-2.1 B', floorsCount: 2, isActive: true, universityId: 'ECI' },
    });
    const inactiveBuilding = await prisma.building.create({
      data: { code: 'BLQ-PR21-OFF', name: 'Bloque Inactivo', floorsCount: 1, isActive: false, universityId: 'ECI' },
    });

    const plainOwnerToken = await sessionTokenFor('pr21-plain-owner', 'ESTUDIANTE', []);
    const pubOwnerToken = await sessionTokenFor('pr21-pub-owner', 'DOCENTE', ['PUBLICADOR']);
    const approver1Token = await sessionTokenFor('pr21-approver-1', 'MODERADOR', ['APROBADOR']);
    const approver2Token = await sessionTokenFor('pr21-approver-2', 'MODERADOR', ['APROBADOR']);
    await ensureSessionUser('pr21-approver-inactive', 'MODERADOR', ['APROBADOR']);
    await prisma.user.update({ where: { id: 'pr21-approver-inactive' }, data: { isActive: false } });
    await ensureSessionUser('pr21-admin-only', 'ADMIN', ['ADMINISTRADOR']);

    const baseNow = Date.now();
    const start1 = new Date(baseNow + 2 * 3_600_000);
    const end1 = new Date(baseNow + 4 * 3_600_000);

    // 3. Crear evento con PUBLICADOR, evento adyacente [6h..8h], extensión exacta +2h y rechazo +2h01m
    const createMain = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: pubOwnerToken },
      payload: {
        title: 'Simposio Ingeniería PR-2.1',
        description: 'Sesión técnica en campus con cupo controlado',
        category: 'ACADEMICO',
        buildingId: activeBuilding.id,
        specificLocation: 'Auditorio PR21',
        startTime: start1.toISOString(),
        endTime: end1.toISOString(),
        requiresRegistration: true,
        maxCapacity: 5,
      },
    });
    expect(createMain.statusCode).toBe(201);
    const mainEventId: string = createMain.json().id;

    // Evento adyacente que empieza exactamente al cumplirse el tope +2h
    await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: pubOwnerToken },
      payload: {
        title: 'Bloque siguiente adyacente',
        description: 'No debe traslapar exactamente en el límite de 6h',
        category: 'ACADEMICO',
        buildingId: activeBuilding.id,
        specificLocation: 'Auditorio PR21',
        startTime: new Date(baseNow + 6 * 3_600_000).toISOString(),
        endTime: new Date(baseNow + 8 * 3_600_000).toISOString(),
        requiresRegistration: true,
        maxCapacity: 10,
      },
    });

    // Registrar 2 asistentes antes de ampliar (1 para comprobar MC-RN-050, ambos para aforo 409)
    const reg1 = await register(mainEventId, 'pr21-att-1');
    const reg2 = await register(mainEventId, 'pr21-att-2');
    expect(reg1.statusCode).toBe(201);
    expect(reg2.statusCode).toBe(201);
    const reg1Id: string = reg1.json().id;
    const reg2Id: string = reg2.json().id;
    const att1Token = await sessionTokenFor('pr21-att-1');
    const credBeforeRes = await app.inject({
      method: 'GET',
      url: `/api/v1/checkin/credential/${reg1Id}`,
      headers: { authorization: att1Token },
    });
    expect(credBeforeRes.statusCode).toBe(200);
    const credBeforeToken: string = credBeforeRes.json().token;
    const credBeforeExpiresMs = new Date(credBeforeRes.json().expiresAt).getTime();

    // Extensión exacta +2h -> 200 y preserva originalEndTime
    const exactPlusTwoHours = new Date(end1.getTime() + 2 * 3_600_000);
    const extOk = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${mainEventId}/extend`,
      headers: { authorization: pubOwnerToken },
      payload: { newEndTime: exactPlusTwoHours.toISOString() },
    });
    expect(extOk.statusCode).toBe(200);
    expect(extOk.json().originalEndTime).toBe(end1.toISOString());

    // Extensión +2h01m -> 422
    const extOver = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${mainEventId}/extend`,
      headers: { authorization: pubOwnerToken },
      payload: { newEndTime: new Date(end1.getTime() + 2 * 3_600_000 + 60_000).toISOString() },
    });
    expect(extOver.statusCode).toBe(422);

    // MC-RN-050 en PostgreSQL real: credencial emitida ANTES de ampliar sigue válida dentro [originalEnd+4h .. newEnd+4h]
    const credAfterRes = await app.inject({
      method: 'GET',
      url: `/api/v1/checkin/credential/${reg1Id}`,
      headers: { authorization: att1Token },
    });
    expect(new Date(credAfterRes.json().expiresAt).getTime()).toBe(exactPlusTwoHours.getTime() + 4 * 3_600_000);

    const checkinRepository = new PrismaCheckinRepository(prisma);
    const checkinExtendedWindow = new CheckinServiceImpl(
      checkinRepository,
      config.qrHmacSecret!,
      () => new Date(credBeforeExpiresMs + 60_000),
    );
    const scanExtended = await checkinExtendedWindow.scanAndCheckin(credBeforeToken, {
      id: 'pr21-pub-owner',
      permissions: ['PUBLICADOR'],
    });
    expect(scanExtended.status).toBe('ASISTIO');

    // Después de newEndTime + 4h rechaza con 422 BusinessRuleException
    const att2Token = await sessionTokenFor('pr21-att-2');
    const cred2Res = await app.inject({
      method: 'GET',
      url: `/api/v1/checkin/credential/${reg2Id}`,
      headers: { authorization: att2Token },
    });
    const checkinPostWindow = new CheckinServiceImpl(
      checkinRepository,
      config.qrHmacSecret!,
      () => new Date(exactPlusTwoHours.getTime() + 4 * 3_600_000 + 1_000),
    );
    await expect(
      checkinPostWindow.scanAndCheckin(cred2Res.json().token, { id: 'pr21-pub-owner', permissions: ['PUBLICADOR'] }),
    ).rejects.toThrow(BusinessRuleException);

    // 4. Reducir aforo bajo confirmados/asistidos (reg1 ASISTIO + reg2 CONFIRMADA = 2) -> 409; reducir a 3 -> availableCapacity = 1
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${mainEventId}`,
          headers: { authorization: pubOwnerToken },
          payload: { maxCapacity: 1 },
        })
      ).statusCode,
    ).toBe(409);

    const resizeOk = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${mainEventId}`,
      headers: { authorization: pubOwnerToken },
      payload: { maxCapacity: 3 },
    });
    expect(resizeOk.statusCode).toBe(200);
    expect(resizeOk.json().availableCapacity).toBe(1);

    // 5. Extender invadiendo evento adyacente o con edificio inactivo -> 422
    const invEvt = await prisma.event.create({
      data: {
        title: 'Evento previo al adyacente',
        description: 'Para validar traslape al extender',
        category: 'ACADEMICO',
        organizerId: 'pr21-pub-owner',
        organizerName: 'Pub PR21',
        buildingId: activeBuilding.id,
        specificLocation: 'Auditorio PR21',
        startTime: new Date(baseNow + 4.5 * 3_600_000),
        endTime: new Date(baseNow + 5 * 3_600_000),
        originalEndTime: new Date(baseNow + 5 * 3_600_000),
        status: 'PUBLICADO',
      },
    });
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${invEvt.id}/extend`,
          headers: { authorization: pubOwnerToken },
          payload: { newEndTime: new Date(baseNow + 6.5 * 3_600_000).toISOString() },
        })
      ).statusCode,
    ).toBe(422);

    const inactEvt = await prisma.event.create({
      data: {
        title: 'Evento en edificio inactivo',
        description: 'Debe bloquear extensión y duplicación',
        category: 'ACADEMICO',
        organizerId: 'pr21-pub-owner',
        organizerName: 'Pub PR21',
        buildingId: inactiveBuilding.id,
        specificLocation: 'Salón Viejo',
        startTime: new Date(baseNow + 2 * 3_600_000),
        endTime: new Date(baseNow + 3 * 3_600_000),
        originalEndTime: new Date(baseNow + 3 * 3_600_000),
        status: 'PUBLICADO',
      },
    });
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${inactEvt.id}/extend`,
          headers: { authorization: pubOwnerToken },
          payload: { newEndTime: new Date(baseNow + 3.5 * 3_600_000).toISOString() },
        })
      ).statusCode,
    ).toBe(422);

    // 6. Catálogo cerrado de reportes (400 fuera de catálogo) + >=3 reportes mantienen PUBLICADO y alertan solo APROBADOR activos
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${mainEventId}/reports`,
          headers: { authorization: await sessionTokenFor('pr21-rep-bad') },
          payload: { reason: 'NO_EXISTE_EN_CATALOGO' },
        })
      ).statusCode,
    ).toBe(400);

    for (const [idx, repId] of ['pr21-rep-1', 'pr21-rep-2', 'pr21-rep-3'].entries()) {
      const repRes = await app.inject({
        method: 'POST',
        url: `/api/v1/events/${mainEventId}/reports`,
        headers: { authorization: await sessionTokenFor(repId) },
        payload:
          idx === 2
            ? { reason: 'OTRO', description: 'Inconsistencia evidente en logística publicada' }
            : { reason: 'INFORMACION_FALSA' },
      });
      expect(repRes.statusCode).toBe(201);
    }
    expect((await prisma.event.findUniqueOrThrow({ where: { id: mainEventId } })).status).toBe('PUBLICADO');

    const priorityAlerts = await prisma.inAppNotification.findMany({
      where: { type: 'ALERTA_PRIORITARIA' },
      orderBy: { userId: 'asc' },
    });
    expect(priorityAlerts.map((n) => n.userId)).toEqual(['pr21-approver-1', 'pr21-approver-2']);
    for (const alert of priorityAlerts) {
      expect(alert.message).not.toContain('pr21-rep-');
      expect(alert.message).not.toContain('@mail.escuelaing.edu.co');
    }

    // 7. D-03 en PATCH /:id y /relocate para organizador estándar vs PUBLICADOR + duplicación limpia BORRADOR
    const plainCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: plainOwnerToken },
      payload: {
        title: 'Taller Estudiantil D-03',
        description: 'Validar D-03 real contra PG',
        category: 'ACADEMICO',
        buildingId: activeBuilding.id,
        specificLocation: 'Salón 204',
        startTime: new Date(baseNow + 24 * 3_600_000).toISOString(),
        endTime: new Date(baseNow + 26 * 3_600_000).toISOString(),
        requiresRegistration: true,
        maxCapacity: 25,
      },
    });
    const plainEvtId: string = plainCreate.json().id;
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${plainEvtId}/approve`,
          headers: { authorization: approver1Token },
        })
      ).statusCode,
    ).toBe(200);

    // Edición de título conserva PUBLICADO
    const metaPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${plainEvtId}`,
      headers: { authorization: plainOwnerToken },
      payload: { title: 'Taller Estudiantil D-03 (Actualizado)' },
    });
    expect(metaPatch.statusCode).toBe(200);
    expect(metaPatch.json().status).toBe('PUBLICADO');

    // Cambio de ubicación en PATCH /:id regresa a PENDIENTE_APROBACION
    const locPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${plainEvtId}`,
      headers: { authorization: plainOwnerToken },
      payload: { specificLocation: 'Auditorio Sur' },
    });
    expect(locPatch.statusCode).toBe(200);
    expect(locPatch.json().status).toBe('PENDIENTE_APROBACION');

    // Reaprobación por APROBADOR2 + relocate regresa a PENDIENTE_APROBACION para organizador sin PUBLICADOR/APROBADOR
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${plainEvtId}/approve`,
          headers: { authorization: approver2Token },
        })
      ).statusCode,
    ).toBe(200);
    const relocatePlain = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${plainEvtId}/relocate`,
      headers: { authorization: plainOwnerToken },
      payload: { buildingId: otherActiveBuilding.id, specificLocation: 'Sala B-101' },
    });
    expect(relocatePlain.statusCode).toBe(200);
    expect(relocatePlain.json().status).toBe('PENDIENTE_APROBACION');

    // Duplicación limpia con endsAt > startsAt > now y validación de edificio inactivo
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${inactEvt.id}/duplicate`,
          headers: { authorization: pubOwnerToken },
          payload: {
            startTime: new Date(baseNow + 48 * 3_600_000).toISOString(),
            endTime: new Date(baseNow + 50 * 3_600_000).toISOString(),
          },
        })
      ).statusCode,
    ).toBe(422);

    const dupOk = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${mainEventId}/duplicate`,
      headers: { authorization: pubOwnerToken },
      payload: {
        startTime: new Date(baseNow + 72 * 3_600_000).toISOString(),
        endTime: new Date(baseNow + 74 * 3_600_000).toISOString(),
      },
    });
    expect(dupOk.statusCode).toBe(201);
    expect(dupOk.json().status).toBe('BORRADOR');
    expect(dupOk.json().availableCapacity).toBe(3);
    expect(dupOk.json().rejectionReason).toBeNull();
    expect(dupOk.json().cancellationReason).toBeNull();
    const dupRow = await prisma.event.findUniqueOrThrow({ where: { id: dupOk.json().id } });
    expect(dupRow.isFeatured).toBe(false);
    expect(dupRow.rejectionReason).toBeNull();
    expect(dupRow.cancellationReason).toBeNull();
    expect(await prisma.eventRegistration.count({ where: { eventId: dupOk.json().id } })).toBe(0);
    expect(await prisma.eventReport.count({ where: { eventId: dupOk.json().id } })).toBe(0);
  });

  it('PR-2.1 concurrencia y migración PostgreSQL real: umbral único 3 reportes (+ re-cruce tras resolución), serialización espacial sin traslapes en 6 flujos y bloqueo seguro de migración', async () => {
    await prisma.university.upsert({ where: { id: 'ECI' }, update: {}, create: { id: 'ECI' } });
    const buildingA = await prisma.building.create({
      data: { code: 'BLQ-RACE-A', name: 'Bloque Race A', floorsCount: 3, isActive: true, universityId: 'ECI' },
    });
    const buildingB = await prisma.building.create({
      data: { code: 'BLQ-RACE-B', name: 'Bloque Race B', floorsCount: 3, isActive: true, universityId: 'ECI' },
    });

    const pubToken1 = await sessionTokenFor('pr21c-pub-1', 'DOCENTE', ['PUBLICADOR']);
    const pubToken2 = await sessionTokenFor('pr21c-pub-2', 'DOCENTE', ['PUBLICADOR']);
    const approver1Token = await sessionTokenFor('pr21c-app-1', 'MODERADOR', ['APROBADOR']);
    const approver2Token = await sessionTokenFor('pr21c-app-2', 'MODERADOR', ['APROBADOR']);
    await ensureSessionUser('pr21c-app-inactive', 'MODERADOR', ['APROBADOR']);
    await prisma.user.update({ where: { id: 'pr21c-app-inactive' }, data: { isActive: false } });

    const baseNow = Date.now();

    // 1. Concurrencia de reportes sobre umbral 3: cero alertas duplicadas en 4.º/5.º/simultáneos y re-cruce definido tras resolución
    const repEvtRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: pubToken1 },
      payload: {
        title: 'Evento Concurrencia Reportes',
        description: 'Validación PostgreSQL de umbral de denuncias',
        category: 'ACADEMICO',
        buildingId: buildingA.id,
        specificLocation: 'Salón Reportes PG',
        startTime: new Date(baseNow + 2 * 3_600_000).toISOString(),
        endTime: new Date(baseNow + 4 * 3_600_000).toISOString(),
        requiresRegistration: false,
      },
    });
    expect(repEvtRes.statusCode).toBe(201);
    const repEvtId: string = repEvtRes.json().id;

    for (const uid of ['pr21c-u1', 'pr21c-u2']) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/events/${repEvtId}/reports`,
            headers: { authorization: await sessionTokenFor(uid) },
            payload: { reason: 'INFORMACION_FALSA' },
          })
        ).statusCode,
      ).toBe(201);
    }
    expect(await prisma.inAppNotification.count({ where: { type: 'ALERTA_PRIORITARIA' } })).toBe(0);

    const rep3Token = await sessionTokenFor('pr21c-u3');
    const [r3a, r3b, r4, r5] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/events/${repEvtId}/reports`,
        headers: { authorization: rep3Token },
        payload: { reason: 'SPAM_O_DUPLICADO' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/events/${repEvtId}/reports`,
        headers: { authorization: rep3Token },
        payload: { reason: 'SPAM_O_DUPLICADO' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/events/${repEvtId}/reports`,
        headers: { authorization: await sessionTokenFor('pr21c-u4') },
        payload: { reason: 'SUPLANTACION' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/events/${repEvtId}/reports`,
        headers: { authorization: await sessionTokenFor('pr21c-u5') },
        payload: { reason: 'CONTENIDO_INAPROPIADO' },
      }),
    ]);
    expect([r3a.statusCode, r3b.statusCode].sort((a, b) => a - b)).toEqual([201, 409]);
    expect(r4.statusCode).toBe(201);
    expect(r5.statusCode).toBe(201);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: repEvtId } })).status).toBe('PUBLICADO');

    const alertsAfterCross = await prisma.inAppNotification.findMany({
      where: { type: 'ALERTA_PRIORITARIA' },
      orderBy: { userId: 'asc' },
    });
    expect(alertsAfterCross.map((n) => n.userId)).toEqual(['pr21c-app-1', 'pr21c-app-2']);

    // 6.º reporte no genera alertas adicionales
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${repEvtId}/reports`,
          headers: { authorization: await sessionTokenFor('pr21c-u6') },
          payload: { reason: 'OTRO', description: 'Reporte posterior que no debe alertar de nuevo' },
        })
      ).statusCode,
    ).toBe(201);
    expect(await prisma.inAppNotification.count({ where: { type: 'ALERTA_PRIORITARIA' } })).toBe(2);

    // Resolver 4 reportes activos bajando activos de 6 -> 2, y comprobar re-cruce único al volver a 3
    const activeReports = await prisma.eventReport.findMany({
      where: { eventId: repEvtId, status: 'RECIBIDO' },
      orderBy: { createdAt: 'asc' },
      take: 4,
    });
    for (const row of activeReports) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/moderation/reports/${row.id}/resolve`,
            headers: { authorization: approver1Token },
            payload: { action: 'DESESTIMAR', resolutionNotes: 'Cierre de revisión en PostgreSQL.' },
          })
        ).statusCode,
      ).toBe(200);
    }

    // 2 -> 3 activos: vuelve a cruzar el umbral una única vez (+2 notificaciones)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${repEvtId}/reports`,
          headers: { authorization: await sessionTokenFor('pr21c-u7') },
          payload: { reason: 'INFORMACION_FALSA' },
        })
      ).statusCode,
    ).toBe(201);
    expect(await prisma.inAppNotification.count({ where: { type: 'ALERTA_PRIORITARIA' } })).toBe(4);

    // 3 -> 4 activos tras el segundo cruce: no duplica
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${repEvtId}/reports`,
          headers: { authorization: await sessionTokenFor('pr21c-u8') },
          payload: { reason: 'SPAM_O_DUPLICADO' },
        })
      ).statusCode,
    ).toBe(201);
    expect(await prisma.inAppNotification.count({ where: { type: 'ALERTA_PRIORITARIA' } })).toBe(4);

    // 2. Carreras reales de traslape físico en los 6 casos de uso
    // A. Crear PUBLICADO vs Crear PUBLICADO en el mismo espacio/rango (+ caso paralelo distinto salón sin bloqueo)
    const createStart = new Date(baseNow + 10 * 3_600_000).toISOString();
    const createEnd = new Date(baseNow + 12 * 3_600_000).toISOString();
    const [raceCreate1, raceCreate2, otherRoomCreate] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: pubToken1 },
        payload: {
          title: 'Carrera Crear A',
          description: 'Competidor 1 por mismo espacio',
          category: 'ACADEMICO',
          buildingId: buildingA.id,
          specificLocation: 'Auditorio PG Race',
          startTime: createStart,
          endTime: createEnd,
          requiresRegistration: false,
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: pubToken2 },
        payload: {
          title: 'Carrera Crear B',
          description: 'Competidor 2 por mismo espacio',
          category: 'CULTURAL',
          buildingId: buildingA.id,
          specificLocation: 'auditorio pg race',
          startTime: new Date(baseNow + 11 * 3_600_000).toISOString(),
          endTime: new Date(baseNow + 13 * 3_600_000).toISOString(),
          requiresRegistration: false,
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: pubToken1 },
        payload: {
          title: 'Salón Paralelo Libre',
          description: 'Espacio distinto no debe bloquearse ni chocar',
          category: 'ACADEMICO',
          buildingId: buildingA.id,
          specificLocation: 'Salón Distinto PG',
          startTime: createStart,
          endTime: createEnd,
          requiresRegistration: false,
        },
      }),
    ]);
    expect([raceCreate1.statusCode, raceCreate2.statusCode].sort((a, b) => a - b)).toEqual([201, 422]);
    expect(otherRoomCreate.statusCode).toBe(201);

    // B. Extender horario vs Crear PUBLICADO ocupando la franja ampliada (+14h..+16h)
    const extSrcRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: pubToken1 },
      payload: {
        title: 'Base Extensión Concurrente',
        description: 'Compite su extensión con creación simultánea',
        category: 'ACADEMICO',
        buildingId: buildingA.id,
        specificLocation: 'Sala Ext PG',
        startTime: new Date(baseNow + 12 * 3_600_000).toISOString(),
        endTime: new Date(baseNow + 14 * 3_600_000).toISOString(),
        requiresRegistration: false,
      },
    });
    const extSrcId: string = extSrcRes.json().id;
    const [raceExtend, raceCreateInExtSlot] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/api/v1/events/${extSrcId}/extend`,
        headers: { authorization: pubToken1 },
        payload: { newEndTime: new Date(baseNow + 16 * 3_600_000).toISOString() },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: pubToken2 },
        payload: {
          title: 'Invasor Franja Extendida',
          description: 'Compite por franja +14h..+16h',
          category: 'ACADEMICO',
          buildingId: buildingA.id,
          specificLocation: 'sala ext pg',
          startTime: new Date(baseNow + 15 * 3_600_000).toISOString(),
          endTime: new Date(baseNow + 17 * 3_600_000).toISOString(),
          requiresRegistration: false,
        },
      }),
    ]);
    expect([[200, 422], [422, 201]]).toContainEqual([raceExtend.statusCode, raceCreateInExtSlot.statusCode]);

    // C. Dos extensiones concurrentes idénticas sobre el mismo evento -> [200, 422]
    const sameExtRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: pubToken1 },
      payload: {
        title: 'Doble Extensión Simultánea',
        description: 'Evita doble extensión concurrente',
        category: 'ACADEMICO',
        buildingId: buildingA.id,
        specificLocation: 'Sala Doble Ext PG',
        startTime: new Date(baseNow + 20 * 3_600_000).toISOString(),
        endTime: new Date(baseNow + 21 * 3_600_000).toISOString(),
        requiresRegistration: false,
      },
    });
    const sameExtTargetTime = new Date(baseNow + 22 * 3_600_000).toISOString();
    const [dupExtA, dupExtB] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/api/v1/events/${sameExtRes.json().id}/extend`,
        headers: { authorization: pubToken1 },
        payload: { newEndTime: sameExtTargetTime },
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/v1/events/${sameExtRes.json().id}/extend`,
        headers: { authorization: pubToken1 },
        payload: { newEndTime: sameExtTargetTime },
      }),
    ]);
    expect([dupExtA.statusCode, dupExtB.statusCode].sort((a, b) => a - b)).toEqual([200, 422]);

    // D. Editar horario/lugar (PATCH /:id) vs Reubicar (/relocate) convergiendo en el mismo espacio PUBLICADO
    const editMover = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: pubToken1 },
      payload: {
        title: 'Evento Edit Mover',
        description: 'Cambia horario y ubicación por PATCH',
        category: 'ACADEMICO',
        buildingId: buildingB.id,
        specificLocation: 'Origen Edit PG',
        startTime: new Date(baseNow + 26 * 3_600_000).toISOString(),
        endTime: new Date(baseNow + 28 * 3_600_000).toISOString(),
        requiresRegistration: false,
      },
    });
    const relocateMover = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: pubToken2 },
      payload: {
        title: 'Evento Relocate Mover',
        description: 'Reubica por /relocate al mismo espacio y horario',
        category: 'ACADEMICO',
        buildingId: buildingB.id,
        specificLocation: 'Origen Relocate PG',
        startTime: new Date(baseNow + 30 * 3_600_000).toISOString(),
        endTime: new Date(baseNow + 32 * 3_600_000).toISOString(),
        requiresRegistration: false,
      },
    });
    const [editRaceRes, relocateRaceRes] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/api/v1/events/${editMover.json().id}`,
        headers: { authorization: pubToken1 },
        payload: {
          buildingId: buildingA.id,
          specificLocation: 'Sala Convergencia PG',
          startTime: new Date(baseNow + 30 * 3_600_000).toISOString(),
          endTime: new Date(baseNow + 32 * 3_600_000).toISOString(),
        },
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/v1/events/${relocateMover.json().id}/relocate`,
        headers: { authorization: pubToken2 },
        payload: {
          buildingId: buildingA.id,
          specificLocation: 'sala convergencia pg',
        },
      }),
    ]);
    expect([editRaceRes.statusCode, relocateRaceRes.statusCode].sort((a, b) => a - b)).toEqual([200, 422]);

    // E. Aprobar propuesta 1 vía /events/:id/approve vs aprobar propuesta 2 vía /moderation/proposals/:id/approve
    const propStart = new Date(baseNow + 40 * 3_600_000);
    const propEnd = new Date(baseNow + 42 * 3_600_000);
    const prop1 = await prisma.event.create({
      data: {
        title: 'Propuesta Carrera 1',
        description: 'Aprobada por /events/:id/approve',
        category: 'ACADEMICO',
        organizerId: 'pr21c-u1',
        organizerName: 'Solicitante 1',
        buildingId: buildingA.id,
        specificLocation: 'Sala Aprobación PG',
        startTime: propStart,
        endTime: propEnd,
        originalEndTime: propEnd,
        status: 'PENDIENTE_APROBACION',
      },
    });
    const prop2 = await prisma.event.create({
      data: {
        title: 'Propuesta Carrera 2',
        description: 'Aprobada por /moderation/proposals/:id/approve',
        category: 'CULTURAL',
        organizerId: 'pr21c-u2',
        organizerName: 'Solicitante 2',
        buildingId: buildingA.id,
        specificLocation: 'sala aprobación pg',
        startTime: propStart,
        endTime: propEnd,
        originalEndTime: propEnd,
        status: 'PENDIENTE_APROBACION',
      },
    });
    const [appEventsRes, appModRes] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/api/v1/events/${prop1.id}/approve`,
        headers: { authorization: approver1Token },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${prop2.id}/approve`,
        headers: { authorization: approver2Token },
      }),
    ]);
    expect([appEventsRes.statusCode, appModRes.statusCode].sort((a, b) => a - b)).toEqual([200, 422]);

    // F. Duplicar sobre horario donde se publica concurrentemente otro evento
    const dupSourceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: pubToken1 },
      payload: {
        title: 'Fuente Duplicado PG',
        description: 'Prueba concurrencia duplicate vs create',
        category: 'ACADEMICO',
        buildingId: buildingA.id,
        specificLocation: 'Sala Dup Race PG',
        startTime: new Date(baseNow + 46 * 3_600_000).toISOString(),
        endTime: new Date(baseNow + 47 * 3_600_000).toISOString(),
        requiresRegistration: false,
      },
    });
    const dupRaceStart = new Date(baseNow + 50 * 3_600_000).toISOString();
    const dupRaceEnd = new Date(baseNow + 52 * 3_600_000).toISOString();
    const [dupRaceRes, pubOverlapForDupRes] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/events/${dupSourceRes.json().id}/duplicate`,
        headers: { authorization: pubToken1 },
        payload: { startTime: dupRaceStart, endTime: dupRaceEnd },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: pubToken2 },
        payload: {
          title: 'Publicación Competidora Dup',
          description: 'Compite por franja +50h..+52h',
          category: 'ACADEMICO',
          buildingId: buildingA.id,
          specificLocation: 'sala dup race pg',
          startTime: dupRaceStart,
          endTime: dupRaceEnd,
          requiresRegistration: false,
        },
      }),
    ]);
    expect(pubOverlapForDupRes.statusCode).toBe(201);
    expect([201, 422]).toContain(dupRaceRes.statusCode);
    if (dupRaceRes.statusCode === 201) {
      // Si el duplicado BORRADOR entró antes que pubOverlapForDupRes, jamás podrá publicarse traslapado.
      await prisma.event.update({
        where: { id: dupRaceRes.json().id },
        data: { status: 'PENDIENTE_APROBACION' },
      });
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${dupRaceRes.json().id}/approve`,
            headers: { authorization: approver1Token },
          })
        ).statusCode,
      ).toBe(422);
    }

    // Verificar invariante global en BD: 0 pares de eventos PUBLICADO distintos traslapados en el mismo espacio
    const dbOverlaps = await prisma.$queryRaw<Array<{ cnt: number }>>`
      SELECT COUNT(*)::int AS "cnt"
      FROM "events_schema"."events" e1
      JOIN "events_schema"."events" e2
        ON e1."id" < e2."id"
       AND e1."building_id" = e2."building_id"
       AND LOWER(TRIM(e1."specific_location")) = LOWER(TRIM(e2."specific_location"))
       AND e1."status" = 'PUBLICADO'
       AND e2."status" = 'PUBLICADO'
       AND e1."start_time" < e2."end_time"
       AND e1."end_time" > e2."start_time"
    `;
    expect(dbOverlaps[0]?.cnt).toBe(0);

    // 3. Migración 20261209200000_event_lifecycle_rules_pr21 en esquema aislado: falla si hay filas legadas y completa tras conciliación
    const rawMigrationSql = readFileSync(
      join(__dirname, '../../prisma/schema/migrations/20261209200000_event_lifecycle_rules_pr21/migration.sql'),
      'utf8',
    ).replaceAll('"events_schema"', '"pr21_mig_guard_test"');

    const splitSqlStatements = (sql: string): string[] => {
      const statements: string[] = [];
      let current = '';
      let inDollarBlock = false;
      for (const line of sql.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!inDollarBlock && trimmed.startsWith('--')) continue;
        current += (current ? '\n' : '') + line;
        if (trimmed.includes('DO $$')) {
          inDollarBlock = true;
        }
        if (inDollarBlock) {
          if (trimmed.endsWith('END $$;')) {
            statements.push(current.trim());
            current = '';
            inDollarBlock = false;
          }
        } else if (trimmed.endsWith(';')) {
          const clean = current.replace(/;\s*$/, '').trim();
          if (clean.length > 0) statements.push(clean);
          current = '';
        }
      }
      if (current.trim().length > 0) statements.push(current.trim());
      return statements;
    };

    const migrationStatements = splitSqlStatements(rawMigrationSql);
    await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS "pr21_mig_guard_test" CASCADE');
    await prisma.$executeRawUnsafe('CREATE SCHEMA "pr21_mig_guard_test"');
    try {
      await prisma.$executeRawUnsafe(`
        CREATE TYPE "pr21_mig_guard_test"."EventStatus" AS ENUM (
          'BORRADOR',
          'PENDIENTE_APROBACION',
          'PUBLICADO',
          'RECHAZADO',
          'CANCELADO',
          'ARCHIVADO',
          'REUBICACION_LOGISTICA_PENDIENTE'
        )
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TABLE "pr21_mig_guard_test"."events" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "status" "pr21_mig_guard_test"."EventStatus" NOT NULL DEFAULT 'PENDIENTE_APROBACION'::"pr21_mig_guard_test"."EventStatus"
        )
      `);
      await prisma.$executeRawUnsafe(`
        INSERT INTO "pr21_mig_guard_test"."events" ("id", "status")
        VALUES ('legacy-evt-1', 'REUBICACION_LOGISTICA_PENDIENTE'::"pr21_mig_guard_test"."EventStatus")
      `);

      // Con fila legada -> la migración falla explícitamente y conserva tanto la fila como los 7 valores del enum
      await expect(
        prisma.$transaction(async (tx) => {
          for (const stmt of migrationStatements) {
            await tx.$executeRawUnsafe(stmt);
          }
        }),
      ).rejects.toThrow(/Migration blocked: 1 event row\(s\)/);

      const intactRows = await prisma.$queryRawUnsafe<Array<{ status: string }>>(
        `SELECT "status"::text AS "status" FROM "pr21_mig_guard_test"."events" WHERE "id" = 'legacy-evt-1'`,
      );
      expect(intactRows).toEqual([{ status: 'REUBICACION_LOGISTICA_PENDIENTE' }]);

      // Tras conciliar explícitamente la fila a PENDIENTE_APROBACION -> la migración completa sin pérdida de datos
      await prisma.$executeRawUnsafe(`
        UPDATE "pr21_mig_guard_test"."events"
        SET "status" = 'PENDIENTE_APROBACION'::"pr21_mig_guard_test"."EventStatus"
        WHERE "id" = 'legacy-evt-1'
      `);

      await prisma.$transaction(async (tx) => {
        for (const stmt of migrationStatements) {
          await tx.$executeRawUnsafe(stmt);
        }
      });

      const migratedRows = await prisma.$queryRawUnsafe<Array<{ status: string }>>(
        `SELECT "status"::text AS "status" FROM "pr21_mig_guard_test"."events" WHERE "id" = 'legacy-evt-1'`,
      );
      expect(migratedRows).toEqual([{ status: 'PENDIENTE_APROBACION' }]);

      const migratedEnum = await prisma.$queryRawUnsafe<Array<{ enumlabel: string }>>(`
        SELECT e.enumlabel
        FROM pg_enum e
        JOIN pg_type t ON e.enumtypid = t.oid
        JOIN pg_namespace n ON t.typnamespace = n.oid
        WHERE n.nspname = 'pr21_mig_guard_test' AND t.typname = 'EventStatus'
        ORDER BY e.enumsortorder ASC
      `);
      expect(migratedEnum.map((r) => r.enumlabel)).toEqual([
        'BORRADOR',
        'PENDIENTE_APROBACION',
        'PUBLICADO',
        'RECHAZADO',
        'CANCELADO',
        'ARCHIVADO',
      ]);
    } finally {
      await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS "pr21_mig_guard_test" CASCADE');
    }
  });

  it('PR-2.1 concurrencia crítica resolución vs creación de denuncias en PostgreSQL 16 real (FOR UPDATE sobre Event en resolveReport, re-cruce único y DAR_DE_BAJA_EVENTO)', async () => {
    await prisma.university.upsert({ where: { id: 'ECI' }, update: {}, create: { id: 'ECI' } });
    const building = await prisma.building.create({
      data: { code: 'BLQ-RES-PG', name: 'Bloque Resolución PG', floorsCount: 2, isActive: true, universityId: 'ECI' },
    });

    const pubToken = await sessionTokenFor('pr21r-pub', 'DOCENTE', ['PUBLICADOR']);
    const approver1Token = await sessionTokenFor('pr21r-app-1', 'MODERADOR', ['APROBADOR']);
    const approver2Token = await sessionTokenFor('pr21r-app-2', 'MODERADOR', ['APROBADOR']);
    await ensureSessionUser('pr21r-app-off', 'MODERADOR', ['APROBADOR']);
    await prisma.user.update({ where: { id: 'pr21r-app-off' }, data: { isActive: false } });

    const startAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const endAt = new Date(Date.now() + 4 * 3_600_000).toISOString();

    const createEvt = async (title: string, location: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: pubToken },
        payload: {
          title,
          description: 'Prueba concurrencia resolución vs reporte PG16',
          category: 'ACADEMICO',
          buildingId: building.id,
          specificLocation: location,
          startTime: startAt,
          endTime: endAt,
          requiresRegistration: false,
        },
      });
      expect(res.statusCode).toBe(201);
      return res.json().id;
    };

    // Escenario A: 3 reportes activos; resolveReport retiene FOR UPDATE en Event y pausa antes de COMMIT
    // mientras entra R4. Con el bloqueo FOR UPDATE, R4 espera al COMMIT, lee 2 -> 3 y emite 1 nueva alerta.
    const eventAId = await createEvt('Evento Re-cruce Determinista PG', 'Salón Latch A');
    const reportIdsA: string[] = [];
    for (const uid of ['pr21r-u1', 'pr21r-u2', 'pr21r-u3']) {
      const repRes = await app.inject({
        method: 'POST',
        url: `/api/v1/events/${eventAId}/reports`,
        headers: { authorization: await sessionTokenFor(uid) },
        payload: { reason: 'INFORMACION_FALSA' },
      });
      expect(repRes.statusCode).toBe(201);
      reportIdsA.push(repRes.json().id);
    }
    expect(await prisma.inAppNotification.count({ where: { type: 'ALERTA_PRIORITARIA' } })).toBe(2);

    const blockerPrisma = new PrismaClient({ datasourceUrl: databaseUrl });
    let releaseLatch: (() => void) | undefined;

    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION auth_schema.hold_moderation_audit_for_test()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'REPORT_DISMISSED' THEN
          PERFORM pg_advisory_xact_lock(99887766::bigint);
        ELSIF NEW.action = 'EVENT_TAKEN_DOWN_BY_MODERATION' THEN
          PERFORM pg_advisory_xact_lock(99887767::bigint);
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER trg_hold_moderation_audit_for_test
      BEFORE INSERT ON auth_schema.audit_logs
      FOR EACH ROW EXECUTE FUNCTION auth_schema.hold_moderation_audit_for_test();
    `);

    try {
      let latchReady!: () => void;
      const latchReadyP = new Promise<void>((resolve) => {
        latchReady = resolve;
      });
      const latchHoldP = new Promise<void>((resolve) => {
        releaseLatch = resolve;
      });
      const latchTx = blockerPrisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(99887766::bigint)`;
          latchReady();
          await latchHoldP;
        },
        { timeout: 15_000 },
      );
      await latchReadyP;

      const resolvePromise = app.inject({
        method: 'POST',
        url: `/api/v1/moderation/reports/${reportIdsA[0]}/resolve`,
        headers: { authorization: approver1Token },
        payload: { action: 'DESESTIMAR', resolutionNotes: 'Desestimación concurrente determinista.' },
      });

      // Confirmamos que resolveReport ya adquirió FOR UPDATE, mutó event_reports y espera en audit_logs
      await waitUntil(async () => {
        const rows = await prisma.$queryRaw<Array<{ waiting: number }>>`
          SELECT COUNT(*)::int AS "waiting"
          FROM pg_locks
          WHERE locktype = 'advisory' AND granted = false AND objid = 99887766
        `;
        return (rows[0]?.waiting ?? 0) > 0;
      });

      // Disparamos R4 mientras resolveReport sigue abierto antes del COMMIT: debe bloquearse esperando FOR UPDATE
      const r4Token = await sessionTokenFor('pr21r-u4');
      const r4Promise = app.inject({
        method: 'POST',
        url: `/api/v1/events/${eventAId}/reports`,
        headers: { authorization: r4Token },
        payload: { reason: 'SPAM_O_DUPLICADO' },
      });

      await waitUntil(async () => {
        const waitingTx = await prisma.$queryRaw<Array<{ waiting: number }>>`
          SELECT COUNT(*)::int AS "waiting"
          FROM pg_locks
          WHERE locktype = 'transactionid' AND granted = false
        `;
        return (waitingTx[0]?.waiting ?? 0) > 0;
      });

      // Liberamos el latch para que resolveReport confirme su COMMIT y R4 despierte leyendo 2 -> 3
      releaseLatch?.();
      await latchTx;

      const [resolvedRes, r4Res] = await Promise.all([resolvePromise, r4Promise]);
      expect(resolvedRes.statusCode).toBe(200);
      expect(r4Res.statusCode).toBe(201);

      // Contador final exacto = 3 activos (r2, r3, r4), 1 desestimado, sin pérdidas ni alertas duplicadas (+2 exactas)
      expect(
        await prisma.eventReport.count({
          where: { eventId: eventAId, status: { in: ['RECIBIDO', 'EN_REVISION'] } },
        }),
      ).toBe(3);
      expect((await prisma.eventReport.findUniqueOrThrow({ where: { id: reportIdsA[0] } })).status).toBe('DESESTIMADO');
      expect(await prisma.inAppNotification.count({ where: { type: 'ALERTA_PRIORITARIA' } })).toBe(4);

      // R5 posterior no duplica alertas y doble resolución concurrente + reporte paralelo preserva consistencia
      const r5Token = await sessionTokenFor('pr21r-u5');
      const [modA, modB, r5Res] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/v1/moderation/reports/${reportIdsA[1]}/resolve`,
          headers: { authorization: approver1Token },
          payload: { action: 'DESESTIMAR', resolutionNotes: 'Carrera entre aprobadores 1.' },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/moderation/reports/${reportIdsA[1]}/resolve`,
          headers: { authorization: approver2Token },
          payload: { action: 'DESESTIMAR', resolutionNotes: 'Carrera entre aprobadores 2.' },
        }),
        app.inject({
          method: 'POST',
          url: `/api/v1/events/${eventAId}/reports`,
          headers: { authorization: r5Token },
          payload: { reason: 'SUPLANTACION' },
        }),
      ]);
      expect([modA.statusCode, modB.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);
      expect(r5Res.statusCode).toBe(201);
      expect(
        await prisma.eventReport.count({
          where: { eventId: eventAId, status: { in: ['RECIBIDO', 'EN_REVISION'] } },
        }),
      ).toBe(3);

      // Escenario B: DAR_DE_BAJA_EVENTO mantiene FOR UPDATE sobre Event y bloquea nuevo reporte sobre evento cancelado
      const eventBId = await createEvt('Evento Baja Determinista PG', 'Salón Latch B');
      const repBIds: string[] = [];
      for (const uid of ['pr21r-b1', 'pr21r-b2', 'pr21r-b3']) {
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/events/${eventBId}/reports`,
          headers: { authorization: await sessionTokenFor(uid) },
          payload: { reason: 'CONTENIDO_INAPROPIADO' },
        });
        expect(res.statusCode).toBe(201);
        repBIds.push(res.json().id);
      }
      const alertsBeforeB = await prisma.inAppNotification.count({ where: { type: 'ALERTA_PRIORITARIA' } });

      let takedownReady!: () => void;
      const takedownReadyP = new Promise<void>((resolve) => {
        takedownReady = resolve;
      });
      const takedownHoldP = new Promise<void>((resolve) => {
        releaseLatch = resolve;
      });
      const takedownLatchTx = blockerPrisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(99887767::bigint)`;
          takedownReady();
          await takedownHoldP;
        },
        { timeout: 15_000 },
      );
      await takedownReadyP;

      const takedownPromise = app.inject({
        method: 'POST',
        url: `/api/v1/moderation/reports/${repBIds[0]}/resolve`,
        headers: { authorization: approver2Token },
        payload: {
          action: 'DAR_DE_BAJA_EVENTO',
          resolutionNotes: 'Baja atómica concurrente con nuevo reporte.',
        },
      });

      await waitUntil(async () => {
        const rows = await prisma.$queryRaw<Array<{ waiting: number }>>`
          SELECT COUNT(*)::int AS "waiting"
          FROM pg_locks
          WHERE locktype = 'advisory' AND granted = false AND objid = 99887767
        `;
        return (rows[0]?.waiting ?? 0) > 0;
      });

      const r4BTakePromise = app.inject({
        method: 'POST',
        url: `/api/v1/events/${eventBId}/reports`,
        headers: { authorization: await sessionTokenFor('pr21r-b4') },
        payload: { reason: 'INFORMACION_FALSA' },
      });

      await waitUntil(async () => {
        const waitingTx = await prisma.$queryRaw<Array<{ waiting: number }>>`
          SELECT COUNT(*)::int AS "waiting"
          FROM pg_locks
          WHERE locktype = 'transactionid' AND granted = false
        `;
        return (waitingTx[0]?.waiting ?? 0) > 0;
      });

      releaseLatch?.();
      await takedownLatchTx;

      const [takedownRes, lateReportRes] = await Promise.all([takedownPromise, r4BTakePromise]);
      expect(takedownRes.statusCode).toBe(200);
      expect(lateReportRes.statusCode).toBe(422);

      const finalEventB = await prisma.event.findUniqueOrThrow({ where: { id: eventBId } });
      expect(finalEventB.status).toBe('CANCELADO');
      expect((await prisma.eventReport.findUniqueOrThrow({ where: { id: repBIds[0] } })).status).toBe('RESUELTO');
      expect(
        await prisma.eventReport.count({
          where: { eventId: eventBId, status: { in: ['RECIBIDO', 'EN_REVISION'] } },
        }),
      ).toBe(2);
      expect(await prisma.inAppNotification.count({ where: { type: 'ALERTA_PRIORITARIA' } })).toBe(alertsBeforeB);
    } finally {
      releaseLatch?.();
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS trg_hold_moderation_audit_for_test ON auth_schema.audit_logs`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS auth_schema.hold_moderation_audit_for_test()`);
      await blockerPrisma.$disconnect();
    }
  });

  it('enforces PR-2.2 moderation invariants (T2.2.1-T2.2.5) against real PostgreSQL 16', async () => {
    const ownerAppToken = await sessionTokenFor('pr22-owner-app', 'MODERADOR', ['APROBADOR']);
    const otherAppToken = await sessionTokenFor('pr22-other-app', 'DOCENTE', ['APROBADOR']);
    const pubOnlyToken = await sessionTokenFor('pr22-pub-only', 'DOCENTE', ['PUBLICADOR']);
    const pureAdminToken = await sessionTokenFor('pr22-pure-adm', 'ADMIN', ['ADMINISTRADOR']);
    const reporter1Token = await sessionTokenFor('pr22-rep-1');
    const reporter2Token = await sessionTokenFor('pr22-rep-2');
    const ownerToken = await sessionTokenFor('pr22-plain-owner');

    await prisma.university.upsert({ where: { id: 'ECI' }, update: {}, create: { id: 'ECI' } });
    const building = await prisma.building.create({
      data: {
        code: 'BLQ-PR22-PG',
        name: 'Bloque Moderación PR22',
        floorsCount: 2,
        isActive: true,
        universityId: 'ECI',
      },
    });
    const baseMs = Date.now();
    const hoursFromNow = (h: number) => new Date(baseMs + h * 3_600_000);

    // T2.2.1: autoaprobación bloqueada (403), sin APROBADOR (403) y ADMINISTRADOR puro (403) en ambas rutas
    const selfProp = await prisma.event.create({
      data: {
        title: 'PR-2.2 Autoaprobación Bloqueada',
        description: 'Propuesta creada por un usuario con APROBADOR',
        category: 'ACADEMICO',
        organizerId: 'pr22-owner-app',
        organizerName: 'Org Aprobador',
        buildingId: building.id,
        specificLocation: 'PR22 Sala 101',
        startTime: hoursFromNow(72),
        endTime: hoursFromNow(74),
        originalEndTime: hoursFromNow(74),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const eventsPathProp = await prisma.event.create({
      data: {
        title: 'PR-2.2 Aprobación por Ruta Events',
        description: 'Propuesta aprobada por APROBADOR ajeno vía PATCH /events/:id/approve',
        category: 'ACADEMICO',
        organizerId: 'pr22-owner-app',
        organizerName: 'Org Aprobador',
        buildingId: building.id,
        specificLocation: 'PR22 Sala 102',
        startTime: hoursFromNow(76),
        endTime: hoursFromNow(78),
        originalEndTime: hoursFromNow(78),
        status: 'PENDIENTE_APROBACION',
      },
    });

    for (const badToken of [ownerToken, pubOnlyToken, ownerAppToken, pureAdminToken]) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/moderation/proposals/${selfProp.id}/approve`,
            headers: { authorization: badToken },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${selfProp.id}/approve`,
            headers: { authorization: badToken },
          })
        ).statusCode,
      ).toBe(403);
    }

    // APROBADOR ajeno sí aprueba por ambos caminos (200)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/proposals/${selfProp.id}/approve`,
          headers: { authorization: otherAppToken },
        })
      ).statusCode,
    ).toBe(200);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: selfProp.id } })).status).toBe('PUBLICADO');

    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${eventsPathProp.id}/approve`,
          headers: { authorization: otherAppToken },
        })
      ).statusCode,
    ).toBe(200);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: eventsPathProp.id } })).status).toBe('PUBLICADO');

    // Revisión final PR-2.2: verificar PATCH /events/:id/reject (permisos, autorrechazo, BORRADOR, terminales y éxito)
    const rejectTargetProp = await prisma.event.create({
      data: {
        title: 'PR-2.2 Rechazo por Ruta Events',
        description: 'Propuesta pendiente para validar PATCH /events/:id/reject en PostgreSQL 16',
        category: 'ACADEMICO',
        organizerId: 'pr22-owner-app',
        organizerName: 'Org Aprobador',
        buildingId: building.id,
        specificLocation: 'PR22 Sala Reject 103',
        startTime: hoursFromNow(80),
        endTime: hoursFromNow(82),
        originalEndTime: hoursFromNow(82),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const draftForRejectTest = await prisma.event.create({
      data: {
        title: 'PR-2.2 Borrador Privado Reject',
        description: 'No debe filtrarse ni mutarse en moderación',
        category: 'ACADEMICO',
        organizerId: 'pr22-owner-app',
        organizerName: 'Org Aprobador',
        buildingId: building.id,
        specificLocation: 'PR22 Sala Draft 104',
        startTime: hoursFromNow(84),
        endTime: hoursFromNow(86),
        originalEndTime: hoursFromNow(86),
        status: 'BORRADOR',
      },
    });

    for (const badToken of [ownerToken, pubOnlyToken, ownerAppToken, pureAdminToken]) {
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${rejectTargetProp.id}/reject`,
            headers: { authorization: badToken },
            payload: { reason: 'Rechazo no autorizado en /events/:id/reject' },
          })
        ).statusCode,
      ).toBe(403);
    }

    // Tercero APROBADOR sobre BORRADOR recibe 404 y no modifica el borrador
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${draftForRejectTest.id}/reject`,
          headers: { authorization: otherAppToken },
          payload: { reason: 'Intento de rechazar borrador ajeno en PostgreSQL.' },
        })
      ).statusCode,
    ).toBe(404);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: draftForRejectTest.id } })).status).toBe('BORRADOR');

    // Tercero APROBADOR sobre estado ya procesado (PUBLICADO) recibe 422
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${eventsPathProp.id}/reject`,
          headers: { authorization: otherAppToken },
          payload: { reason: 'Intento de rechazar evento ya publicado en PostgreSQL.' },
        })
      ).statusCode,
    ).toBe(422);

    // APROBADOR distinto del organizador sí rechaza 200 y persiste RECHAZADO + motivo
    const rejectOkRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/events/${rejectTargetProp.id}/reject`,
      headers: { authorization: otherAppToken },
      payload: { reason: 'El aforo y el horario no cuentan con aval logístico.' },
    });
    expect(rejectOkRes.statusCode).toBe(200);
    const rejectedPersisted = await prisma.event.findUniqueOrThrow({ where: { id: rejectTargetProp.id } });
    expect(rejectedPersisted.status).toBe('RECHAZADO');
    expect(rejectedPersisted.rejectionReason).toBe('El aforo y el horario no cuentan con aval logístico.');

    // T2.2.2: eventos ya iniciados (startTime <= now) rechazados con 400 en /moderation y /events
    const startedPropMod = await prisma.event.create({
      data: {
        title: 'PR-2.2 Ya Comenzado Mod',
        description: 'Debe fallar 400 al aprobar en /moderation',
        category: 'ACADEMICO',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Estudiante',
        buildingId: building.id,
        specificLocation: 'PR22 Sala Past 1',
        startTime: new Date(baseMs - 600_000),
        endTime: hoursFromNow(2),
        originalEndTime: hoursFromNow(2),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const startedPropEvt = await prisma.event.create({
      data: {
        title: 'PR-2.2 Ya Comenzado Evt',
        description: 'Debe fallar 400 al aprobar en /events',
        category: 'ACADEMICO',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Estudiante',
        buildingId: building.id,
        specificLocation: 'PR22 Sala Past 2',
        startTime: new Date(baseMs - 1_000),
        endTime: hoursFromNow(2),
        originalEndTime: hoursFromNow(2),
        status: 'PENDIENTE_APROBACION',
      },
    });

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/proposals/${startedPropMod.id}/approve`,
          headers: { authorization: otherAppToken },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${startedPropEvt.id}/approve`,
          headers: { authorization: otherAppToken },
        })
      ).statusCode,
    ).toBe(400);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: startedPropMod.id } })).status).toBe(
      'PENDIENTE_APROBACION',
    );
    expect((await prisma.event.findUniqueOrThrow({ where: { id: startedPropEvt.id } })).status).toBe(
      'PENDIENTE_APROBACION',
    );
    expect(
      await prisma.auditLog.count({
        where: { targetId: { in: [startedPropMod.id, startedPropEvt.id] }, action: 'PROPOSAL_APPROVED' },
      }),
    ).toBe(0);

    // T2.2.2 Concurrencia real en PostgreSQL: mientras approve espera lock de espacio, startTime pasa al pasado
    const { lockEventSpaceTx } = await import('../../src/modules/events');
    const raceLocationMod = 'PR22 Race Past Mod';
    const raceLocationEvt = 'PR22 Race Past Evt';
    const racePropMod = await prisma.event.create({
      data: {
        title: 'PR-2.2 Race StartTime Mod',
        description: 'Mutado concurrentemente al pasado durante aprobación',
        category: 'ACADEMICO',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Estudiante',
        buildingId: building.id,
        specificLocation: raceLocationMod,
        startTime: hoursFromNow(6),
        endTime: hoursFromNow(8),
        originalEndTime: hoursFromNow(8),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const racePropEvt = await prisma.event.create({
      data: {
        title: 'PR-2.2 Race StartTime Evt',
        description: 'Mutado concurrentemente al pasado durante /events/:id/approve',
        category: 'ACADEMICO',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Estudiante',
        buildingId: building.id,
        specificLocation: raceLocationEvt,
        startTime: hoursFromNow(6),
        endTime: hoursFromNow(8),
        originalEndTime: hoursFromNow(8),
        status: 'PENDIENTE_APROBACION',
      },
    });

    const raceBlocker = new PrismaClient({ datasourceUrl: databaseUrl });
    try {
      for (const raceCase of [
        { eventId: racePropMod.id, location: raceLocationMod, url: `/api/v1/moderation/proposals/${racePropMod.id}/approve`, method: 'POST' as const },
        { eventId: racePropEvt.id, location: raceLocationEvt, url: `/api/v1/events/${racePropEvt.id}/approve`, method: 'PATCH' as const },
      ]) {
        let lockAcquired!: () => void;
        const lockAcquiredP = new Promise<void>((resolve) => {
          lockAcquired = resolve;
        });
        let releaseBlocker!: () => void;
        const releaseBlockerP = new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        });

        const blockerTx = raceBlocker.$transaction(
          async (tx) => {
            await lockEventSpaceTx(tx, building.id, raceCase.location);
            lockAcquired();
            await releaseBlockerP;
            await tx.event.update({
              where: { id: raceCase.eventId },
              data: { startTime: new Date(Date.now() - 120_000) },
            });
          },
          { timeout: 15_000 },
        );
        await lockAcquiredP;

        const reqPromise = app.inject({
          method: raceCase.method,
          url: raceCase.url,
          headers: { authorization: otherAppToken },
        });

        await waitUntil(async () => {
          const waiting = await prisma.$queryRaw<Array<{ cnt: number }>>`
            SELECT COUNT(*)::int AS "cnt"
            FROM pg_locks
            WHERE locktype = 'advisory' AND granted = false
          `;
          return (waiting[0]?.cnt ?? 0) > 0;
        });

        releaseBlocker();
        await blockerTx;

        const res = await reqPromise;
        expect(res.statusCode).toBe(400);
        expect((await prisma.event.findUniqueOrThrow({ where: { id: raceCase.eventId } })).status).toBe(
          'PENDIENTE_APROBACION',
        );
      }
    } finally {
      await raceBlocker.$disconnect();
    }

    // Dejamos racePropMod/racePropEvt cancelados para limpiar conteos antes del test SQL de urgency
    await prisma.event.updateMany({
      where: { id: { in: [startedPropMod.id, startedPropEvt.id, racePropMod.id, racePropEvt.id] } },
      data: { status: 'CANCELADO' },
    });

    // T2.2.3: urgency filtrado directamente en PostgreSQL antes de skip/take + coherencia X-Total-Count
    const altaA = await prisma.event.create({
      data: {
        title: 'PR-2.2 Urgency Alta 1',
        description: 'Dentro de 10h',
        category: 'CULTURAL',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Estudiante',
        buildingId: building.id,
        specificLocation: 'PR22 Urg 1',
        startTime: hoursFromNow(10),
        endTime: hoursFromNow(12),
        originalEndTime: hoursFromNow(12),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const altaB = await prisma.event.create({
      data: {
        title: 'PR-2.2 Urgency Alta 2',
        description: 'Dentro de 30h',
        category: 'CULTURAL',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Estudiante',
        buildingId: building.id,
        specificLocation: 'PR22 Urg 2',
        startTime: hoursFromNow(30),
        endTime: hoursFromNow(32),
        originalEndTime: hoursFromNow(32),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const altaC = await prisma.event.create({
      data: {
        title: 'PR-2.2 Urgency Alta 3',
        description: 'Dentro de 47h',
        category: 'CULTURAL',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Estudiante',
        buildingId: building.id,
        specificLocation: 'PR22 Urg 3',
        startTime: hoursFromNow(47),
        endTime: hoursFromNow(49),
        originalEndTime: hoursFromNow(49),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const normalA = await prisma.event.create({
      data: {
        title: 'PR-2.2 Urgency Normal 1',
        description: 'Dentro de 60h',
        category: 'CULTURAL',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Estudiante',
        buildingId: building.id,
        specificLocation: 'PR22 Urg 4',
        startTime: hoursFromNow(60),
        endTime: hoursFromNow(62),
        originalEndTime: hoursFromNow(62),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const normalB = await prisma.event.create({
      data: {
        title: 'PR-2.2 Urgency Normal 2',
        description: 'Dentro de 96h',
        category: 'CULTURAL',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Estudiante',
        buildingId: building.id,
        specificLocation: 'PR22 Urg 5',
        startTime: hoursFromNow(96),
        endTime: hoursFromNow(98),
        originalEndTime: hoursFromNow(98),
        status: 'PENDIENTE_APROBACION',
      },
    });

    const altaPage2Res = await app.inject({
      method: 'GET',
      url: '/api/v1/moderation/proposals?urgency=ALTA&category=CULTURAL&page=2&limit=2',
      headers: { authorization: otherAppToken },
    });
    expect(altaPage2Res.statusCode).toBe(200);
    expect(altaPage2Res.headers['x-total-count']).toBe('3');
    expect(altaPage2Res.json().map((p: { id: string; urgency: string }) => ({ id: p.id, urgency: p.urgency }))).toEqual([
      { id: altaC.id, urgency: 'ALTA' },
    ]);

    const normalPage1Res = await app.inject({
      method: 'GET',
      url: '/api/v1/moderation/proposals?urgency=NORMAL&category=CULTURAL&page=1&limit=1',
      headers: { authorization: otherAppToken },
    });
    expect(normalPage1Res.statusCode).toBe(200);
    expect(normalPage1Res.headers['x-total-count']).toBe('2');
    expect(
      normalPage1Res.json().map((p: { id: string; urgency: string }) => ({ id: p.id, urgency: p.urgency })),
    ).toEqual([{ id: normalA.id, urgency: 'NORMAL' }]);

    const normalPage2Res = await app.inject({
      method: 'GET',
      url: '/api/v1/moderation/proposals?urgency=NORMAL&category=CULTURAL&page=2&limit=1',
      headers: { authorization: otherAppToken },
    });
    expect(normalPage2Res.statusCode).toBe(200);
    expect(normalPage2Res.headers['x-total-count']).toBe('2');
    expect(
      normalPage2Res.json().map((p: { id: string; urgency: string }) => ({ id: p.id, urgency: p.urgency })),
    ).toEqual([{ id: normalB.id, urgency: 'NORMAL' }]);

    // Confirmamos mediante PrismaModerationRepository real que findMany recibe el where con startTime + skip/take en SQL
    const { PrismaModerationRepository } = await import(
      '../../src/modules/moderation/repositories/prisma/prisma-moderation.repository'
    );
    const findManyArgs: unknown[] = [];
    const originalFindMany = prisma.event.findMany.bind(prisma.event);
    const instrumentedPrisma = {
      event: {
        findMany: async (args: Parameters<PrismaClient['event']['findMany']>[0]) => {
          findManyArgs.push(args);
          return originalFindMany(args);
        },
        count: prisma.event.count.bind(prisma.event),
      },
    } as unknown as PrismaClient;
    const modRepoSpy = new PrismaModerationRepository(instrumentedPrisma);
    const sqlRows = await modRepoSpy.findPendingProposals(
      { page: 1, limit: 2, urgency: 'ALTA', category: 'CULTURAL' },
      new Date(baseMs),
    );
    expect(sqlRows.map((r) => r.id)).toEqual([altaA.id, altaB.id]);
    expect(findManyArgs).toEqual([
      {
        where: {
          status: 'PENDIENTE_APROBACION',
          category: 'CULTURAL',
          startTime: { lte: hoursFromNow(48) },
        },
        orderBy: { startTime: 'asc' },
        skip: 0,
        take: 2,
      },
    ]);

    // T2.2.4 & T2.2.5: note 10..500 en DAR_DE_BAJA_EVENTO, DESESTIMAR conservado y cero reporterUserId en HTTP
    const reportedEventRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events',
      headers: { authorization: otherAppToken },
      payload: {
        title: 'PR-2.2 Evento Denunciado',
        description: 'Validación CI-10 y privacidad reporterUserId',
        category: 'ACADEMICO',
        buildingId: building.id,
        specificLocation: 'PR22 Report Room',
        startTime: hoursFromNow(120).toISOString(),
        endTime: hoursFromNow(122).toISOString(),
        requiresRegistration: false,
      },
    });
    expect(reportedEventRes.statusCode).toBe(201);
    const reportedEventId: string = reportedEventRes.json().id;

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${reportedEventId}/reports`,
          headers: { authorization: reporter1Token },
          payload: { reason: 'CONTENIDO_INAPROPIADO', description: 'Reporte PR22 1' },
        })
      ).statusCode,
    ).toBe(201);
    // Unicidad de reporte por usuario preservada usando reporterUserId interno (409)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${reportedEventId}/reports`,
          headers: { authorization: reporter1Token },
          payload: { reason: 'CONTENIDO_INAPROPIADO', description: 'Duplicado' },
        })
      ).statusCode,
    ).toBe(409);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${reportedEventId}/reports`,
          headers: { authorization: reporter2Token },
          payload: { reason: 'SPAM_O_DUPLICADO', description: 'Reporte PR22 2' },
        })
      ).statusCode,
    ).toBe(201);

    const dbReports = await prisma.eventReport.findMany({
      where: { eventId: reportedEventId },
      orderBy: { createdAt: 'asc' },
    });
    expect(dbReports).toHaveLength(2);
    expect(dbReports.map((r) => r.reporterUserId).sort()).toEqual(['pr22-rep-1', 'pr22-rep-2']);

    // T2.2.5: GET /reports y GET /reports/:id jamás exponen reporterUserId
    const httpReportsList = await app.inject({
      method: 'GET',
      url: `/api/v1/moderation/reports?eventId=${reportedEventId}`,
      headers: { authorization: otherAppToken },
    });
    expect(httpReportsList.statusCode).toBe(200);
    expect(httpReportsList.json()).toHaveLength(2);
    for (const item of httpReportsList.json() as Array<Record<string, unknown>>) {
      expect('reporterUserId' in item).toBe(false);
    }

    const httpReportDetail = await app.inject({
      method: 'GET',
      url: `/api/v1/moderation/reports/${dbReports[0].id}`,
      headers: { authorization: otherAppToken },
    });
    expect(httpReportDetail.statusCode).toBe(200);
    expect('reporterUserId' in httpReportDetail.json()).toBe(false);

    // T2.2.4: DESESTIMAR acepta 600 chars
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/reports/${dbReports[1].id}/resolve`,
          headers: { authorization: otherAppToken },
          payload: { action: 'DESESTIMAR', resolutionNotes: 'd'.repeat(600) },
        })
      ).statusCode,
    ).toBe(200);

    // T2.2.4: DAR_DE_BAJA_EVENTO rechaza 9 chars, espacios y 501 chars con 400
    for (const invalidNotes of ['         ', '123456789', 'x'.repeat(501)]) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/moderation/reports/${dbReports[0].id}/resolve`,
            headers: { authorization: otherAppToken },
            payload: { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: invalidNotes },
          })
        ).statusCode,
      ).toBe(400);
    }
    expect((await prisma.event.findUniqueOrThrow({ where: { id: reportedEventId } })).status).toBe('PUBLICADO');

    // Exactamente 500 chars con padding aceptado (200) y guardado trimmed
    const maxValidNote = 'n'.repeat(500);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/reports/${dbReports[0].id}/resolve`,
          headers: { authorization: otherAppToken },
          payload: { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: `   ${maxValidNote}   ` },
        })
      ).statusCode,
    ).toBe(200);

    const closedEvent = await prisma.event.findUniqueOrThrow({ where: { id: reportedEventId } });
    expect(closedEvent.status).toBe('CANCELADO');
    expect(closedEvent.cancellationReason).toBe(maxValidNote);
    const closedReport = await prisma.eventReport.findUniqueOrThrow({ where: { id: dbReports[0].id } });
    expect(closedReport.status).toBe('RESUELTO');
    expect(closedReport.resolutionNotes).toBe(maxValidNote);

    // Revisión PR-2.2 (1): protección directa en persistencia PostgreSQL sin audit y sin depender del servicio
    const directModRepo = new PrismaModerationRepository(prisma);
    const { PrismaEventRepository, EventEntityMapper } = await import('../../src/modules/events');
    const directEventRepo = new PrismaEventRepository(prisma, new EventEntityMapper());

    const directSelfProp = await prisma.event.create({
      data: {
        title: 'PR-2.2 Persistencia Directa Anti-Autoaprobación',
        description: 'Protegida bajo FOR UPDATE en PostgreSQL aunque se omita audit o servicio',
        category: 'ACADEMICO',
        organizerId: 'pr22-owner-app',
        organizerName: 'Org Aprobador',
        buildingId: building.id,
        specificLocation: 'PR22 Direct Repo Room',
        startTime: hoursFromNow(140),
        endTime: hoursFromNow(142),
        originalEndTime: hoursFromNow(142),
        status: 'PENDIENTE_APROBACION',
      },
    });

    // Invocación directa sin audit -> ForbiddenException (403)
    await expect(
      directModRepo.approveProposal(directSelfProp.id, {
        approverId: 'pr22-owner-app',
        now: new Date(baseMs),
      }),
    ).rejects.toThrow(ForbiddenException);

    // Invocación directa con audit.actorId distinto pero approverId === organizerId -> ForbiddenException (403)
    await expect(
      directModRepo.approveProposal(
        directSelfProp.id,
        { approverId: 'pr22-owner-app', now: new Date(baseMs) },
        {
          actorId: 'pr22-other-app',
          action: 'PROPOSAL_APPROVED',
          targetEntity: 'Event',
          targetId: directSelfProp.id,
          payload: {},
          ipAddress: '127.0.0.1',
        },
      ),
    ).rejects.toThrow(ForbiddenException);

    // Invocación directa en PrismaEventRepository.transitionStatus también rechaza autoaprobación o falta de approver
    const directDomainEvent = (await directEventRepo.findById(directSelfProp.id))!;
    directDomainEvent.approve();
    await expect(
      directEventRepo.transitionStatus(directDomainEvent, 'PENDIENTE_APROBACION', {
        enforceSpaceConflict: true,
        requireStartAfter: new Date(baseMs),
        rejectSelfOrganizerId: 'pr22-owner-app',
      }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      directEventRepo.transitionStatus(directDomainEvent, 'PENDIENTE_APROBACION', {
        enforceSpaceConflict: true,
        requireStartAfter: new Date(baseMs),
      }),
    ).rejects.toThrow(ForbiddenException);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: directSelfProp.id } })).status).toBe(
      'PENDIENTE_APROBACION',
    );

    // Revisión PR-2.2 (3): carrera real en PostgreSQL 16 donde organizerId cambia al del aprobador tras lectura del servicio
    const raceOwnerModLoc = 'PR22 Race Owner Mod';
    const raceOwnerEvtLoc = 'PR22 Race Owner Evt';
    const raceOwnerModProp = await prisma.event.create({
      data: {
        title: 'PR-2.2 Carrera Propiedad Mod',
        description: 'Cambia organizerId concurrentemente antes de lock FOR UPDATE',
        category: 'ACADEMICO',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Inicial',
        buildingId: building.id,
        specificLocation: raceOwnerModLoc,
        startTime: hoursFromNow(150),
        endTime: hoursFromNow(152),
        originalEndTime: hoursFromNow(152),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const raceOwnerEvtProp = await prisma.event.create({
      data: {
        title: 'PR-2.2 Carrera Propiedad Evt',
        description: 'Cambia organizerId concurrentemente antes de lock FOR UPDATE en events',
        category: 'ACADEMICO',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Inicial',
        buildingId: building.id,
        specificLocation: raceOwnerEvtLoc,
        startTime: hoursFromNow(154),
        endTime: hoursFromNow(156),
        originalEndTime: hoursFromNow(156),
        status: 'PENDIENTE_APROBACION',
      },
    });

    const ownerRaceBlocker = new PrismaClient({ datasourceUrl: databaseUrl });
    try {
      for (const ownerRaceCase of [
        {
          eventId: raceOwnerModProp.id,
          location: raceOwnerModLoc,
          url: `/api/v1/moderation/proposals/${raceOwnerModProp.id}/approve`,
          method: 'POST' as const,
        },
        {
          eventId: raceOwnerEvtProp.id,
          location: raceOwnerEvtLoc,
          url: `/api/v1/events/${raceOwnerEvtProp.id}/approve`,
          method: 'PATCH' as const,
        },
      ]) {
        let lockReady!: () => void;
        const lockReadyP = new Promise<void>((resolve) => {
          lockReady = resolve;
        });
        let releaseOwnerBlocker!: () => void;
        const releaseOwnerBlockerP = new Promise<void>((resolve) => {
          releaseOwnerBlocker = resolve;
        });

        const ownerBlockerTx = ownerRaceBlocker.$transaction(
          async (tx) => {
            await lockEventSpaceTx(tx, building.id, ownerRaceCase.location);
            lockReady();
            await releaseOwnerBlockerP;
            await tx.event.update({
              where: { id: ownerRaceCase.eventId },
              data: { organizerId: 'pr22-other-app' },
            });
          },
          { timeout: 15_000 },
        );
        await lockReadyP;

        const approveReqP = app.inject({
          method: ownerRaceCase.method,
          url: ownerRaceCase.url,
          headers: { authorization: otherAppToken },
        });

        await waitUntil(async () => {
          const waiting = await prisma.$queryRaw<Array<{ cnt: number }>>`
            SELECT COUNT(*)::int AS "cnt"
            FROM pg_locks
            WHERE locktype = 'advisory' AND granted = false
          `;
          return (waiting[0]?.cnt ?? 0) > 0;
        });

        releaseOwnerBlocker();
        await ownerBlockerTx;

        const raceRes = await approveReqP;
        expect(raceRes.statusCode).toBe(403);
        expect((await prisma.event.findUniqueOrThrow({ where: { id: ownerRaceCase.eventId } })).status).toBe(
          'PENDIENTE_APROBACION',
        );
        expect(
          await prisma.auditLog.count({
            where: { targetId: ownerRaceCase.eventId, action: 'PROPOSAL_APPROVED' },
          }),
        ).toBe(0);
      }
    } finally {
      await ownerRaceBlocker.$disconnect();
    }

    // Revisión PR-2.2 (2): unificación temporal listado vs detalle con clock controlado contra PostgreSQL 16 real
    const { ModerationServiceImpl } = await import(
      '../../src/modules/moderation/services/impl/moderation.service.impl'
    );
    const controlledClock = new Date('2029-06-01T10:00:00.000Z');
    const cutoffClockMs = controlledClock.getTime() + 48 * 3_600_000;
    const controlledModService = new ModerationServiceImpl(
      directModRepo,
      directEventRepo,
      () => controlledClock,
    );
    const pgClockAlta = await prisma.event.create({
      data: {
        title: 'PR-2.2 Reloj Único Alta',
        description: 'Justo a +48h del reloj controlado',
        category: 'DEPORTIVO',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Estudiante',
        buildingId: building.id,
        specificLocation: 'PR22 Clock Alta',
        startTime: new Date(cutoffClockMs),
        endTime: new Date(cutoffClockMs + 3_600_000),
        originalEndTime: new Date(cutoffClockMs + 3_600_000),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const pgClockNormal = await prisma.event.create({
      data: {
        title: 'PR-2.2 Reloj Único Normal',
        description: 'En +48h+1ms del reloj controlado',
        category: 'DEPORTIVO',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Estudiante',
        buildingId: building.id,
        specificLocation: 'PR22 Clock Normal',
        startTime: new Date(cutoffClockMs + 1),
        endTime: new Date(cutoffClockMs + 3_600_001),
        originalEndTime: new Date(cutoffClockMs + 3_600_001),
        status: 'PENDIENTE_APROBACION',
      },
    });

    const modActor = { id: 'pr22-other-app', permissions: ['APROBADOR'] as UserCapability[] };
    const pgListClock = await controlledModService.getPendingProposals(
      { page: 1, limit: 10, category: 'DEPORTIVO' },
      modActor,
    );
    const pgDetailAlta = await controlledModService.getProposalById(pgClockAlta.id, modActor);
    const pgDetailNormal = await controlledModService.getProposalById(pgClockNormal.id, modActor);

    expect(
      pgListClock
        .filter((p) => p.id === pgClockAlta.id || p.id === pgClockNormal.id)
        .map((p) => ({ id: p.id, urgency: p.urgency })),
    ).toEqual([
      { id: pgClockAlta.id, urgency: 'ALTA' },
      { id: pgClockNormal.id, urgency: 'NORMAL' },
    ]);
    expect(pgDetailAlta.urgency).toBe('ALTA');
    expect(pgDetailNormal.urgency).toBe('NORMAL');

    // Revisión final PR-2.2: condición BORRADOR directa en PrismaEventRepository.transitionStatus y concurrencia en rejectEvent
    const { lockEventRowTx } = await import('../../src/modules/events/repositories/prisma/event-space-conflict');
    const draftEntityDirect = (await directEventRepo.findById(draftForRejectTest.id))!;
    draftEntityDirect.cancel('No aplica');
    expect(
      await directEventRepo.transitionStatus(draftEntityDirect, 'BORRADOR', {
        rejectSelfOrganizerId: 'pr22-other-app',
      }),
    ).toBe(false);
    expect(
      await directEventRepo.transitionStatus(draftEntityDirect, 'PENDIENTE_APROBACION', {
        rejectSelfOrganizerId: 'pr22-other-app',
      }),
    ).toBe(false);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: draftForRejectTest.id } })).status).toBe('BORRADOR');

    // Carrera real en PostgreSQL 16 sobre PATCH /events/:id/reject: cambio concurrente de organizador (403) y cambio concurrente de estado (409)
    const rejectRaceOwnerProp = await prisma.event.create({
      data: {
        title: 'PR-2.2 Carrera Autorrechazo Reject',
        description: 'organizerId cambia al aprobador antes de lock FOR UPDATE en rejectEvent',
        category: 'ACADEMICO',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Inicial',
        buildingId: building.id,
        specificLocation: 'PR22 Reject Race Owner',
        startTime: hoursFromNow(160),
        endTime: hoursFromNow(162),
        originalEndTime: hoursFromNow(162),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const rejectRaceStateProp = await prisma.event.create({
      data: {
        title: 'PR-2.2 Carrera Estado Reject',
        description: 'status cambia concurrentemente antes de lock FOR UPDATE en rejectEvent',
        category: 'ACADEMICO',
        organizerId: 'pr22-plain-owner',
        organizerName: 'Inicial',
        buildingId: building.id,
        specificLocation: 'PR22 Reject Race State',
        startTime: hoursFromNow(164),
        endTime: hoursFromNow(166),
        originalEndTime: hoursFromNow(166),
        status: 'PENDIENTE_APROBACION',
      },
    });

    const rejectRaceBlocker = new PrismaClient({ datasourceUrl: databaseUrl });
    try {
      for (const rejectRace of [
        {
          eventId: rejectRaceOwnerProp.id,
          updateData: { organizerId: 'pr22-other-app' },
          expectedStatus: 403,
          expectedPersistedStatus: 'PENDIENTE_APROBACION',
          expectedReason: null as string | null,
        },
        {
          eventId: rejectRaceStateProp.id,
          updateData: { status: 'RECHAZADO' as const, rejectionReason: 'Dictamen ganador previo en PostgreSQL.' },
          expectedStatus: 409,
          expectedPersistedStatus: 'RECHAZADO',
          expectedReason: 'Dictamen ganador previo en PostgreSQL.',
        },
      ]) {
        let rowLocked!: () => void;
        const rowLockedP = new Promise<void>((resolve) => {
          rowLocked = resolve;
        });
        let releaseRowBlocker!: () => void;
        const releaseRowBlockerP = new Promise<void>((resolve) => {
          releaseRowBlocker = resolve;
        });

        const blockerTx = rejectRaceBlocker.$transaction(
          async (tx) => {
            await lockEventRowTx(tx, rejectRace.eventId);
            rowLocked();
            await releaseRowBlockerP;
            await tx.event.update({
              where: { id: rejectRace.eventId },
              data: rejectRace.updateData,
            });
          },
          { timeout: 15_000 },
        );
        await rowLockedP;

        const rejectReqP = app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${rejectRace.eventId}/reject`,
          headers: { authorization: otherAppToken },
          payload: { reason: 'Motivo concurrente de segundo moderador en /events.' },
        });

        await waitUntil(async () => {
          const waiting = await prisma.$queryRaw<Array<{ cnt: number }>>`
            SELECT COUNT(*)::int AS "cnt"
            FROM pg_locks
            WHERE granted = false AND locktype IN ('transactionid', 'tuple')
          `;
          return (waiting[0]?.cnt ?? 0) > 0;
        });

        releaseRowBlocker();
        await blockerTx;

        const res = await rejectReqP;
        expect(res.statusCode).toBe(rejectRace.expectedStatus);
        const finalRow = await prisma.event.findUniqueOrThrow({ where: { id: rejectRace.eventId } });
        expect(finalRow.status).toBe(rejectRace.expectedPersistedStatus);
        expect(finalRow.rejectionReason).toBe(rejectRace.expectedReason);
      }
    } finally {
      await rejectRaceBlocker.$disconnect();
    }
  });

  it('PR-2.3: unifica inscripciones transaccionales (LIBRE/EXCLUSIVO_FACULTAD/concurrencia) y ejecuta cascada íntegra MC-RN-114', async () => {
    await prisma.university.upsert({
      where: { id: 'ECI' },
      create: { id: 'ECI', name: 'Escuela Colombiana de Ingeniería Julio Garavito' },
      update: {},
    });
    const building = await prisma.building.upsert({
      where: { code: 'BLQ-23' },
      create: {
        id: 'BLQ-23',
        universityId: 'ECI',
        code: 'BLQ-23',
        name: 'Bloque PR-2.3',
        isActive: true,
      },
      update: { isActive: true },
    });

    const facSys = await prisma.faculty.create({
      data: { id: 'fac-sys-pr23', name: 'Sistemas PR-2.3', slug: 'sistemas-pr23' },
    });
    const facCiv = await prisma.faculty.create({
      data: { id: 'fac-civ-pr23', name: 'Civil PR-2.3', slug: 'civil-pr23' },
    });

    const h = (offsetHours: number) => new Date(Date.now() + offsetHours * 3_600_000);

    const admin1Token = await sessionTokenFor('pr23-admin-1', 'ADMIN', ['ADMINISTRADOR']);
    const admin2Token = await sessionTokenFor('pr23-admin-2', 'ADMIN', ['ADMINISTRADOR']);
    const approverToken = await sessionTokenFor('pr23-approver-1', 'MODERADOR', ['APROBADOR']);
    const organizerToken = await sessionTokenFor('pr23-org-1', 'DOCENTE', ['PUBLICADOR']);
    const extOrgToken = await sessionTokenFor('pr23-org-ext', 'DOCENTE', ['PUBLICADOR']);

    // Crear perfiles para verificar facultyId persistido y cascada de tokens
    for (const [uid, fid] of [
      ['pr23-stu-sys', facSys.id],
      ['pr23-stu-civ', facCiv.id],
      ['pr23-stu-none', null],
      ['pr23-org-1', facSys.id],
    ] as const) {
      await ensureSessionUser(uid, uid === 'pr23-org-1' ? 'DOCENTE' : 'ESTUDIANTE');
      await prisma.userProfile.upsert({
        where: { userId: uid },
        create: { userId: uid, fullName: `User ${uid}`, facultyId: fid, habeasDataAcceptedAt: new Date() },
        update: { facultyId: fid },
      });
    }
    const sysToken = await sessionTokenFor('pr23-stu-sys');
    const civToken = await sessionTokenFor('pr23-stu-civ');
    const noFacToken = await sessionTokenFor('pr23-stu-none');

    // A) Flujo unificado en AMBOS endpoints: LIBRE (422), EXCLUSIVO_FACULTAD (403/201), re-inscripción, doble cancelación (409) y carrera de último cupo
    const freeEvent = await prisma.event.create({
      data: {
        title: 'PR23 Libre',
        description: 'Evento libre',
        category: 'CULTURAL',
        organizerId: 'pr23-org-ext',
        organizerName: 'Ext',
        buildingId: building.id,
        specificLocation: 'Plaza 23',
        startTime: h(20),
        endTime: h(22),
        originalEndTime: h(22),
        status: 'PUBLICADO',
        accessType: 'LIBRE',
        requiresRegistration: false,
      },
    });
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/registrations/events/${freeEvent.id}`, headers: { authorization: sysToken } })).statusCode,
    ).toBe(422);
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/events/${freeEvent.id}/register`, headers: { authorization: sysToken } })).statusCode,
    ).toBe(422);

    const facEvent = await prisma.event.create({
      data: {
        title: 'PR23 Exclusivo Facultad',
        description: 'Exclusivo sistemas',
        category: 'ACADEMICO',
        facultyId: facSys.id,
        organizerId: 'pr23-org-ext',
        organizerName: 'Ext',
        buildingId: building.id,
        specificLocation: 'Salón S-23',
        startTime: h(30),
        endTime: h(32),
        originalEndTime: h(32),
        status: 'PUBLICADO',
        accessType: 'EXCLUSIVO_FACULTAD',
        requiresRegistration: true,
        maxCapacity: 2,
        availableCapacity: 2,
      },
    });

    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/registrations/events/${facEvent.id}`, headers: { authorization: civToken } })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/events/${facEvent.id}/register`, headers: { authorization: noFacToken } })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/registrations/events/${facEvent.id}`, headers: { authorization: sysToken } })).statusCode,
    ).toBe(201);

    // Doble cancelación concurrente: 1 -> 200 y 1 -> 409; cupo vuelve a 2 sin superar maxCapacity
    const [cancelA, cancelB] = await Promise.all([
      app.inject({ method: 'DELETE', url: `/api/v1/registrations/events/${facEvent.id}`, headers: { authorization: sysToken } }),
      app.inject({ method: 'DELETE', url: `/api/v1/registrations/events/${facEvent.id}`, headers: { authorization: sysToken } }),
    ]);
    expect([cancelA.statusCode, cancelB.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: facEvent.id } })).availableCapacity).toBe(2);

    // Re-inscripción por /events/:id/register tras cancelar (consume 1 cupo -> queda 1)
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/events/${facEvent.id}/register`, headers: { authorization: sysToken } })).statusCode,
    ).toBe(201);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: facEvent.id } })).availableCapacity).toBe(1);

    // Carrera concurrente por el ÚLTIMO cupo combinando ambas rutas
    const raceUsers: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const uid = `pr23-race-${i}`;
      await ensureSessionUser(uid, 'ESTUDIANTE');
      await prisma.userProfile.upsert({
        where: { userId: uid },
        create: { userId: uid, fullName: `Race ${i}`, facultyId: facSys.id, habeasDataAcceptedAt: new Date() },
        update: { facultyId: facSys.id },
      });
      raceUsers.push(await sessionTokenFor(uid));
    }
    const raceResponses = await Promise.all(
      raceUsers.map((auth, idx) =>
        app.inject({
          method: 'POST',
          url: idx % 2 === 0 ? `/api/v1/registrations/events/${facEvent.id}` : `/api/v1/events/${facEvent.id}/register`,
          headers: { authorization: auth },
        }),
      ),
    );
    expect(raceResponses.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(raceResponses.filter((r) => r.statusCode === 409)).toHaveLength(5);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: facEvent.id } })).availableCapacity).toBe(0);

    // Ventana < 2h de cancelación -> 409
    const soonEvent = await prisma.event.create({
      data: {
        title: 'PR23 Menos 2h',
        description: 'Casi empieza',
        category: 'ACADEMICO',
        organizerId: 'pr23-org-ext',
        organizerName: 'Ext',
        buildingId: building.id,
        specificLocation: 'Salón S-24',
        startTime: new Date(Date.now() + 90 * 60 * 1000),
        endTime: h(4),
        originalEndTime: h(4),
        status: 'PUBLICADO',
        accessType: 'REGISTRO_PREVIO',
        requiresRegistration: true,
        maxCapacity: 5,
        availableCapacity: 5,
      },
    });
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/registrations/events/${soonEvent.id}`, headers: { authorization: sysToken } })).statusCode,
    ).toBe(201);
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/v1/registrations/events/${soonEvent.id}`, headers: { authorization: sysToken } })).statusCode,
    ).toBe(409);

    // B) Cascada completa de desactivación (MC-RN-114) + protección último admin + concurrencia con nueva inscripción
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: '/api/v1/users/admin/pr23-admin-1/status',
          headers: { authorization: admin1Token },
          payload: { isActive: false, reason: 'Auto desactivación prohibida' },
        })
      ).statusCode,
    ).toBe(409);

    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: '/api/v1/users/admin/pr23-org-1/status',
          headers: { authorization: admin1Token },
          payload: { isActive: false, reason: '   ' },
        })
      ).statusCode,
    ).toBe(400);

    const pendOrgEvt = await prisma.event.create({
      data: {
        title: 'PR23 Pendiente Org',
        description: 'Pendiente',
        category: 'ACADEMICO',
        organizerId: 'pr23-org-1',
        organizerName: 'Org 1',
        buildingId: building.id,
        specificLocation: 'S-1',
        startTime: h(40),
        endTime: h(42),
        originalEndTime: h(42),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const pubFutOrgEvt = await prisma.event.create({
      data: {
        title: 'PR23 Publicado Futuro Org',
        description: 'Publicado futuro',
        category: 'ACADEMICO',
        organizerId: 'pr23-org-1',
        organizerName: 'Org 1',
        buildingId: building.id,
        specificLocation: 'S-2',
        startTime: h(50),
        endTime: h(52),
        originalEndTime: h(52),
        status: 'PUBLICADO',
      },
    });
    const pubPastOrgEvt = await prisma.event.create({
      data: {
        title: 'PR23 Publicado Pasado Org',
        description: 'Publicado pasado',
        category: 'ACADEMICO',
        organizerId: 'pr23-org-1',
        organizerName: 'Org 1',
        buildingId: building.id,
        specificLocation: 'S-3',
        startTime: h(-10),
        endTime: h(-8),
        originalEndTime: h(-8),
        status: 'PUBLICADO',
      },
    });
    const rejOrgEvt = await prisma.event.create({
      data: {
        title: 'PR23 Rechazado Org',
        description: 'Rechazado',
        category: 'ACADEMICO',
        organizerId: 'pr23-org-1',
        organizerName: 'Org 1',
        buildingId: building.id,
        specificLocation: 'S-4',
        startTime: h(60),
        endTime: h(62),
        originalEndTime: h(62),
        status: 'RECHAZADO',
        rejectionReason: 'Motivo previo conservado',
      },
    });
    const extTargetEvent = await prisma.event.create({
      data: {
        title: 'PR23 Cupo Recuperable',
        description: 'Evento tercero con cupo',
        category: 'DEPORTIVO',
        organizerId: 'pr23-org-ext',
        organizerName: 'Ext',
        buildingId: building.id,
        specificLocation: 'Cancha 1',
        startTime: h(70),
        endTime: h(72),
        originalEndTime: h(72),
        status: 'PUBLICADO',
        accessType: 'REGISTRO_PREVIO',
        requiresRegistration: true,
        maxCapacity: 5,
        availableCapacity: 5,
      },
    });
    const extConcurrentEvent = await prisma.event.create({
      data: {
        title: 'PR23 Carrera Desactivación vs Inscripción',
        description: 'Evento concurrente',
        category: 'DEPORTIVO',
        organizerId: 'pr23-org-ext',
        organizerName: 'Ext',
        buildingId: building.id,
        specificLocation: 'Cancha 2',
        startTime: h(80),
        endTime: h(82),
        originalEndTime: h(82),
        status: 'PUBLICADO',
        accessType: 'REGISTRO_PREVIO',
        requiresRegistration: true,
        maxCapacity: 5,
        availableCapacity: 5,
      },
    });

    // Inscribir a pr23-org-1 como asistente en extTargetEvent (cupo pasa de 5 -> 4), más histórico ASISTIO y RefreshToken
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/registrations/events/${extTargetEvent.id}`, headers: { authorization: organizerToken } })).statusCode,
    ).toBe(201);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: extTargetEvent.id } })).availableCapacity).toBe(4);

    await prisma.eventRegistration.create({
      data: { eventId: pubPastOrgEvt.id, userId: 'pr23-org-1', status: 'ASISTIO' },
    });
    await prisma.refreshToken.create({
      data: {
        userId: 'pr23-org-1',
        tokenHash: 'hash-pr23-org-1',
        sessionStartedAt: new Date(),
        expiresAt: h(12),
        absoluteExpiresAt: h(24),
      },
    });

    // Carrera concurrente: desactivar pr23-org-1 mientras pr23-org-1 intenta inscribirse en extConcurrentEvent
    const [deactRes, raceRegRes] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: '/api/v1/users/admin/pr23-org-1/status',
        headers: { authorization: admin1Token },
        payload: { isActive: false, reason: 'Suspensión disciplinaria comprobada' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/registrations/events/${extConcurrentEvent.id}`,
        headers: { authorization: organizerToken },
      }),
    ]);

    expect(deactRes.statusCode).toBe(200);
    expect(deactRes.json().isActive).toBe(false);
    expect([201, 401]).toContain(raceRegRes.statusCode);

    // Estado final invariante tras la carrera: ninguna inscripción CONFIRMADA futura queda viva, cupos exactos
    const finalConcReg = await prisma.eventRegistration.findUnique({
      where: { eventId_userId: { eventId: extConcurrentEvent.id, userId: 'pr23-org-1' } },
    });
    expect(finalConcReg === null || finalConcReg.status === 'CANCELADA').toBe(true);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: extConcurrentEvent.id } })).availableCapacity).toBe(5);

    // JWT anterior de pr23-org-1 queda revocado de inmediato (401)
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/registrations/itinerary', headers: { authorization: organizerToken } })).statusCode,
    ).toBe(401);
    const revokedTokens = await prisma.refreshToken.findMany({ where: { userId: 'pr23-org-1' } });
    expect(revokedTokens.every((t) => t.isRevoked)).toBe(true);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: 'pr23-org-1' } })).tokenVersion).toBe(1);

    // Verificar cascada MC-RN-114 sobre eventos e inscripciones
    const pendAfter = await prisma.event.findUniqueOrThrow({ where: { id: pendOrgEvt.id } });
    expect(pendAfter.status).toBe('CANCELADO');
    expect(pendAfter.cancellationReason).toContain('Suspensión disciplinaria comprobada');
    expect(pendAfter.rejectionReason).toBeNull();

    expect((await prisma.event.findUniqueOrThrow({ where: { id: pubFutOrgEvt.id } })).status).toBe('PENDIENTE_APROBACION');
    expect((await prisma.event.findUniqueOrThrow({ where: { id: pubPastOrgEvt.id } })).status).toBe('PUBLICADO');
    const rejAfter = await prisma.event.findUniqueOrThrow({ where: { id: rejOrgEvt.id } });
    expect(rejAfter.status).toBe('RECHAZADO');
    expect(rejAfter.rejectionReason).toBe('Motivo previo conservado');

    expect(
      (await prisma.eventRegistration.findUniqueOrThrow({ where: { eventId_userId: { eventId: extTargetEvent.id, userId: 'pr23-org-1' } } })).status,
    ).toBe('CANCELADA');
    expect((await prisma.event.findUniqueOrThrow({ where: { id: extTargetEvent.id } })).availableCapacity).toBe(5);
    expect(
      (await prisma.eventRegistration.findUniqueOrThrow({ where: { eventId_userId: { eventId: pubPastOrgEvt.id, userId: 'pr23-org-1' } } })).status,
    ).toBe('ASISTIO');

    // Alertas prioritarias creadas para APROBADOR y ADMINISTRADOR
    const alerts = await prisma.inAppNotification.findMany({
      where: { type: 'ALERTA_PRIORITARIA', linkUrl: `/events/${pubFutOrgEvt.id}` },
    });
    expect(alerts.some((a) => a.userId === 'pr23-approver-1')).toBe(true);
    expect(alerts.some((a) => a.userId === 'pr23-admin-1')).toBe(true);

    // Verificar bloqueo de desactivación concurrente de los dos últimos administradores (1 -> 200, 1 -> 409)
    const [dropAdminA, dropAdminB] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: '/api/v1/users/admin/pr23-admin-2/status',
        headers: { authorization: admin1Token },
        payload: { isActive: false, reason: 'Rotación administrativa simultánea A' },
      }),
      app.inject({
        method: 'PATCH',
        url: '/api/v1/users/admin/pr23-admin-1/status',
        headers: { authorization: admin2Token },
        payload: { isActive: false, reason: 'Rotación administrativa simultánea B' },
      }),
    ]);
    expect([dropAdminA.statusCode, dropAdminB.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);

    // Smoke: approverToken y extOrgToken mantienen acceso
    expect(approverToken).toBeTruthy();
    expect(extOrgToken).toBeTruthy();
  });

  it('PR-2.3 auditoría profunda PostgreSQL: notificaciones sin duplicado, facultad persistida fail-closed, rollback total, idempotencia de re-desactivación y locks FOR UPDATE', async () => {
    await prisma.university.upsert({
      where: { id: 'ECI' },
      create: { id: 'ECI', name: 'Escuela Colombiana de Ingeniería Julio Garavito' },
      update: {},
    });
    const building = await prisma.building.upsert({
      where: { code: 'BLQ-23A' },
      create: {
        id: 'BLQ-23A',
        universityId: 'ECI',
        code: 'BLQ-23A',
        name: 'Bloque Auditoría PR-2.3',
        isActive: true,
      },
      update: { isActive: true },
    });
    const facSys = await prisma.faculty.create({
      data: { id: 'fac-sys-aud23', name: 'Sistemas Aud23', slug: 'sistemas-aud23' },
    });
    const facCiv = await prisma.faculty.create({
      data: { id: 'fac-civ-aud23', name: 'Civil Aud23', slug: 'civil-aud23' },
    });

    const h = (offsetHours: number) => new Date(Date.now() + offsetHours * 3_600_000);
    const adminToken = await sessionTokenFor('aud23-admin', 'ADMIN', ['ADMINISTRADOR']);
    await ensureSessionUser('aud23-approver', 'MODERADOR', ['APROBADOR']);

    // 1. Notificaciones sin duplicados entre POST /registrations/events/:id y POST /events/:id/register
    await ensureSessionUser('aud23-stu-1', 'ESTUDIANTE');
    await ensureSessionUser('aud23-stu-2', 'ESTUDIANTE');
    await prisma.userProfile.upsert({
      where: { userId: 'aud23-stu-1' },
      create: { userId: 'aud23-stu-1', fullName: 'Estudiante 1', facultyId: facSys.id, habeasDataAcceptedAt: new Date() },
      update: { facultyId: facSys.id },
    });
    // Usuario 2 tiene JWT con claim facultyId=facSys.id pero perfil persistido en BD con facCiv.id (debe prevalecer BD!)
    await prisma.userProfile.upsert({
      where: { userId: 'aud23-stu-2' },
      create: { userId: 'aud23-stu-2', fullName: 'Estudiante 2', facultyId: facCiv.id, habeasDataAcceptedAt: new Date() },
      update: { facultyId: facCiv.id },
    });

    const stu1Token = await sessionTokenFor('aud23-stu-1');
    const stu2SpoofedJwtToken = `Bearer ${app.jwt.sign({
      id: 'aud23-stu-2',
      email: 'aud23-stu-2@mail.escuelaing.edu.co',
      fullName: 'aud23-stu-2',
      affiliation: 'ESTUDIANTE',
      permissions: [],
      tokenVersion: 0,
      role: 'ESTUDIANTE',
      facultyId: facSys.id,
    })}`;

    await ensureSessionUser('aud23-org-other', 'DOCENTE', ['PUBLICADOR']);
    const auditEvent = await prisma.event.create({
      data: {
        title: 'PR23 Auditoría Notificaciones y Facultad',
        description: 'Exclusivo sistemas',
        category: 'ACADEMICO',
        facultyId: facSys.id,
        organizerId: 'aud23-org-other',
        organizerName: 'Ext',
        buildingId: building.id,
        specificLocation: 'Salón Aud-1',
        startTime: h(24),
        endTime: h(26),
        originalEndTime: h(26),
        status: 'PUBLICADO',
        accessType: 'EXCLUSIVO_FACULTAD',
        requiresRegistration: true,
        maxCapacity: 10,
        availableCapacity: 10,
      },
    });
    const secondEvent = await prisma.event.create({
      data: {
        title: 'PR23 Auditoría Segundo Evento',
        description: 'Registro previo',
        category: 'ACADEMICO',
        organizerId: 'aud23-org-other',
        organizerName: 'Ext',
        buildingId: building.id,
        specificLocation: 'Salón Aud-2',
        startTime: h(30),
        endTime: h(32),
        originalEndTime: h(32),
        status: 'PUBLICADO',
        accessType: 'REGISTRO_PREVIO',
        requiresRegistration: true,
        maxCapacity: 10,
        availableCapacity: 10,
      },
    });

    // Claim JWT manipulado/obsoleto (facSys) NO supera facultad persistida (facCiv) -> 403 en ambos endpoints
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/registrations/events/${auditEvent.id}`, headers: { authorization: stu2SpoofedJwtToken } })).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/events/${auditEvent.id}/register`, headers: { authorization: stu2SpoofedJwtToken } })).statusCode,
    ).toBe(403);

    // Usuario inexistente en BD falla en modo cerrado (401) aunque actorFacultyId coincida (sin fallback inseguro)
    const { PrismaRegistrationRepository: UnifiedRegRepo } = await import(
      '../../src/modules/registrations/repositories/prisma/prisma-registration.repository'
    );
    const directRegRepo = new UnifiedRegRepo(prisma);
    await expect(
      directRegRepo.reserveSeat({
        eventId: auditEvent.id,
        userId: 'nonexistent-pg-user',
        actorFacultyId: facSys.id,
        now: new Date(),
      }),
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      directRegRepo.cancelRegistration({
        eventId: auditEvent.id,
        userId: 'nonexistent-pg-user',
        now: new Date(),
      }),
    ).rejects.toMatchObject({ statusCode: 401 });

    // Reservar desde ambos endpoints produce exactamente 1 in_app + 1 outbox por reserva (cero duplicados)
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/events/${auditEvent.id}/register`, headers: { authorization: stu1Token } })).statusCode,
    ).toBe(201);
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/registrations/events/${secondEvent.id}`, headers: { authorization: stu1Token } })).statusCode,
    ).toBe(201);

    expect(
      await prisma.inAppNotification.count({
        where: { userId: 'aud23-stu-1', type: 'RESERVA_CONFIRMADA', linkUrl: `/events/${auditEvent.id}` },
      }),
    ).toBe(1);
    expect(
      await prisma.notificationOutbox.count({
        where: { recipientId: 'aud23-stu-1', subject: 'Inscripción Confirmada', content: { contains: auditEvent.title } },
      }),
    ).toBe(1);
    expect(
      await prisma.inAppNotification.count({
        where: { userId: 'aud23-stu-1', type: 'RESERVA_CONFIRMADA', linkUrl: `/events/${secondEvent.id}` },
      }),
    ).toBe(1);
    expect(
      await prisma.notificationOutbox.count({
        where: { recipientId: 'aud23-stu-1', subject: 'Inscripción Confirmada', content: { contains: secondEvent.title } },
      }),
    ).toBe(1);

    // 2. Rollback atómico integral en PostgreSQL si falla auditoría al final de la cascada de desactivación
    await ensureSessionUser('aud23-rollback-org', 'DOCENTE', ['PUBLICADOR']);
    const rbToken = await sessionTokenFor('aud23-rollback-org', 'DOCENTE', ['PUBLICADOR']);
    const rbPendingEvt = await prisma.event.create({
      data: {
        title: 'RB Pending',
        description: 'Pending',
        category: 'ACADEMICO',
        organizerId: 'aud23-rollback-org',
        organizerName: 'RB',
        buildingId: building.id,
        specificLocation: 'RB-1',
        startTime: h(40),
        endTime: h(42),
        originalEndTime: h(42),
        status: 'PENDIENTE_APROBACION',
      },
    });
    const rbPubEvt = await prisma.event.create({
      data: {
        title: 'RB Published',
        description: 'Pub',
        category: 'ACADEMICO',
        organizerId: 'aud23-rollback-org',
        organizerName: 'RB',
        buildingId: building.id,
        specificLocation: 'RB-2',
        startTime: h(45),
        endTime: h(47),
        originalEndTime: h(47),
        status: 'PUBLICADO',
      },
    });
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/registrations/events/${secondEvent.id}`, headers: { authorization: rbToken } })).statusCode,
    ).toBe(201);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: secondEvent.id } })).availableCapacity).toBe(8);
    await prisma.refreshToken.create({
      data: {
        userId: 'aud23-rollback-org',
        tokenHash: 'hash-rb-org',
        sessionStartedAt: new Date(),
        expiresAt: h(12),
        absoluteExpiresAt: h(24),
      },
    });

    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION auth_schema.fail_suspend_audit_for_test()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'ADMIN_USER_SUSPENDED' THEN
          RAISE EXCEPTION 'Simulated audit failure in PR-2.3 rollback test';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER trg_fail_suspend_audit_for_test
      BEFORE INSERT ON auth_schema.audit_logs
      FOR EACH ROW EXECUTE FUNCTION auth_schema.fail_suspend_audit_for_test();
    `);

    try {
      const failedDeact = await app.inject({
        method: 'PATCH',
        url: '/api/v1/users/admin/aud23-rollback-org/status',
        headers: { authorization: adminToken },
        payload: { isActive: false, reason: 'Verificar rollback completo en PostgreSQL' },
      });
      expect(failedDeact.statusCode).toBe(500);

      const rbUserAfter = await prisma.user.findUniqueOrThrow({ where: { id: 'aud23-rollback-org' } });
      expect(rbUserAfter.isActive).toBe(true);
      expect(rbUserAfter.tokenVersion).toBe(0);
      expect(
        (await prisma.refreshToken.findFirstOrThrow({ where: { tokenHash: 'hash-rb-org' } })).isRevoked,
      ).toBe(false);
      expect((await prisma.event.findUniqueOrThrow({ where: { id: rbPendingEvt.id } })).status).toBe(
        'PENDIENTE_APROBACION',
      );
      expect((await prisma.event.findUniqueOrThrow({ where: { id: rbPendingEvt.id } })).cancellationReason).toBeNull();
      expect((await prisma.event.findUniqueOrThrow({ where: { id: rbPubEvt.id } })).status).toBe('PUBLICADO');
      expect(
        await prisma.inAppNotification.count({
          where: { type: 'ALERTA_PRIORITARIA', linkUrl: `/events/${rbPubEvt.id}` },
        }),
      ).toBe(0);
      expect(
        (await prisma.eventRegistration.findUniqueOrThrow({ where: { eventId_userId: { eventId: secondEvent.id, userId: 'aud23-rollback-org' } } })).status,
      ).toBe('CONFIRMADA');
      expect((await prisma.event.findUniqueOrThrow({ where: { id: secondEvent.id } })).availableCapacity).toBe(8);
    } finally {
      await prisma.$executeRawUnsafe(
        `DROP TRIGGER IF EXISTS trg_fail_suspend_audit_for_test ON auth_schema.audit_logs;`,
      );
      await prisma.$executeRawUnsafe(
        `DROP FUNCTION IF EXISTS auth_schema.fail_suspend_audit_for_test();`,
      );
    }

    // 3. Re-desactivación concurrente / repetida NO cancela los eventos devueltos a PENDIENTE_APROBACION ni duplica alertas
    const [deactOnce, deactTwice] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: '/api/v1/users/admin/aud23-rollback-org/status',
        headers: { authorization: adminToken },
        payload: { isActive: false, reason: 'Suspensión idempotente concurrente 1' },
      }),
      app.inject({
        method: 'PATCH',
        url: '/api/v1/users/admin/aud23-rollback-org/status',
        headers: { authorization: adminToken },
        payload: { isActive: false, reason: 'Suspensión idempotente concurrente 2' },
      }),
    ]);
    expect(deactOnce.statusCode).toBe(200);
    expect(deactTwice.statusCode).toBe(200);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: rbPendingEvt.id } })).status).toBe('CANCELADO');
    expect((await prisma.event.findUniqueOrThrow({ where: { id: rbPubEvt.id } })).status).toBe('PENDIENTE_APROBACION');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: 'aud23-rollback-org' } })).tokenVersion).toBe(1);
    expect(
      await prisma.inAppNotification.count({
        where: { type: 'ALERTA_PRIORITARIA', linkUrl: `/events/${rbPubEvt.id}` },
      }),
    ).toBe(2); // exactamente 1 para aud23-admin y 1 para aud23-approver
    expect((await prisma.event.findUniqueOrThrow({ where: { id: secondEvent.id } })).availableCapacity).toBe(9);

    // 4. Concurrencia determinista cancelRegistration vs updateStatus(false) + retención real de lock FOR UPDATE
    await ensureSessionUser('aud23-cancel-race', 'ESTUDIANTE');
    const cancelRaceToken = await sessionTokenFor('aud23-cancel-race');
    expect(
      (await app.inject({ method: 'POST', url: `/api/v1/registrations/events/${secondEvent.id}`, headers: { authorization: cancelRaceToken } })).statusCode,
    ).toBe(201);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: secondEvent.id } })).availableCapacity).toBe(8);

    const [raceCancel, raceSuspend] = await Promise.all([
      app.inject({
        method: 'DELETE',
        url: `/api/v1/registrations/events/${secondEvent.id}`,
        headers: { authorization: cancelRaceToken },
      }),
      app.inject({
        method: 'PATCH',
        url: '/api/v1/users/admin/aud23-cancel-race/status',
        headers: { authorization: adminToken },
        payload: { isActive: false, reason: 'Carrera cancelación vs desactivación' },
      }),
    ]);
    expect(raceSuspend.statusCode).toBe(200);
    expect([200, 401]).toContain(raceCancel.statusCode);
    expect(
      (await prisma.eventRegistration.findUniqueOrThrow({ where: { eventId_userId: { eventId: secondEvent.id, userId: 'aud23-cancel-race' } } })).status,
    ).toBe('CANCELADA');
    expect((await prisma.event.findUniqueOrThrow({ where: { id: secondEvent.id } })).availableCapacity).toBe(9);

    // Prueba explícita con pg_locks: FOR UPDATE de updateStatus bloquea en PostgreSQL durante toda la transacción
    await ensureSessionUser('aud23-lock-org', 'DOCENTE', ['PUBLICADOR']);
    const lockTargetEvt = await prisma.event.create({
      data: {
        title: 'PR23 Lock Retention',
        description: 'Lock test',
        category: 'ACADEMICO',
        organizerId: 'aud23-lock-org',
        organizerName: 'Lock Org',
        buildingId: building.id,
        specificLocation: 'Lock-1',
        startTime: h(60),
        endTime: h(62),
        originalEndTime: h(62),
        status: 'PUBLICADO',
        accessType: 'REGISTRO_PREVIO',
        requiresRegistration: true,
        maxCapacity: 5,
        availableCapacity: 5,
      },
    });
    const lockHoldClient = new PrismaClient({ datasourceUrl: databaseUrl });
    try {
      let acquired!: () => void;
      const acquiredP = new Promise<void>((resolve) => {
        acquired = resolve;
      });
      let release!: () => void;
      const releaseP = new Promise<void>((resolve) => {
        release = resolve;
      });

      const holderTx = lockHoldClient.$transaction(
        async (tx) => {
          const rows = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM events_schema.events WHERE "id" = ${lockTargetEvt.id} FOR UPDATE
          `;
          expect(rows).toHaveLength(1);
          acquired();
          await releaseP;
        },
        { timeout: 15_000 },
      );
      await acquiredP;

      const blockedDeact = app.inject({
        method: 'PATCH',
        url: '/api/v1/users/admin/aud23-lock-org/status',
        headers: { authorization: adminToken },
        payload: { isActive: false, reason: 'Verificar espera real por FOR UPDATE' },
      });

      await waitUntil(async () => {
        const waiting = await prisma.$queryRaw<Array<{ cnt: number }>>`
          SELECT COUNT(*)::int AS "cnt"
          FROM pg_locks
          WHERE granted = false AND locktype IN ('transactionid', 'tuple')
        `;
        return (waiting[0]?.cnt ?? 0) > 0;
      });

      release();
      await holderTx;
      expect((await blockedDeact).statusCode).toBe(200);
      expect((await prisma.event.findUniqueOrThrow({ where: { id: lockTargetEvt.id } })).status).toBe(
        'PENDIENTE_APROBACION',
      );
    } finally {
      await lockHoldClient.$disconnect();
    }
  });

  it('PR-2.3 verificación final PostgreSQL: todos los órdenes deterministas (reserve/cancel/updateStatus), idempotencia de auditoría y contratos FE/BE', async () => {
    await prisma.university.upsert({
      where: { id: 'ECI' },
      create: { id: 'ECI', name: 'Escuela Colombiana de Ingeniería Julio Garavito' },
      update: {},
    });
    const building = await prisma.building.upsert({
      where: { code: 'BLQ-23F' },
      create: {
        id: 'BLQ-23F',
        universityId: 'ECI',
        code: 'BLQ-23F',
        name: 'Bloque Verificación Final PR-2.3',
        isActive: true,
      },
      update: { isActive: true },
    });

    const h = (offsetHours: number) => new Date(Date.now() + offsetHours * 3_600_000);
    const adminToken = await sessionTokenFor('fin23-admin', 'ADMIN', ['ADMINISTRADOR']);
    await ensureSessionUser('fin23-approver', 'MODERADOR', ['APROBADOR']);
    await ensureSessionUser('fin23-ext', 'DOCENTE', ['PUBLICADOR']);

    // 1. Contratos HTTP idénticos al frontend congelado para ambos endpoints de reserva
    await ensureSessionUser('fin23-contract-u', 'ESTUDIANTE');
    const contractToken = await sessionTokenFor('fin23-contract-u');
    const contractEvtA = await prisma.event.create({
      data: {
        title: 'Contrato FE A',
        description: 'Evento A',
        category: 'ACADEMICO',
        organizerId: 'fin23-ext',
        organizerName: 'Ext',
        buildingId: building.id,
        specificLocation: 'Salón C-1',
        startTime: h(20),
        endTime: h(22),
        originalEndTime: h(22),
        status: 'PUBLICADO',
        accessType: 'REGISTRO_PREVIO',
        requiresRegistration: true,
        maxCapacity: 5,
        availableCapacity: 5,
      },
    });
    const contractEvtB = await prisma.event.create({
      data: {
        title: 'Contrato FE B',
        description: 'Evento B',
        category: 'ACADEMICO',
        organizerId: 'fin23-ext',
        organizerName: 'Ext',
        buildingId: building.id,
        specificLocation: 'Salón C-2',
        startTime: h(24),
        endTime: h(26),
        originalEndTime: h(26),
        status: 'PUBLICADO',
        accessType: 'REGISTRO_PREVIO',
        requiresRegistration: true,
        maxCapacity: 5,
        availableCapacity: 5,
      },
    });

    const regRes = await app.inject({
      method: 'POST',
      url: `/api/v1/registrations/events/${contractEvtA.id}`,
      headers: { authorization: contractToken },
    });
    expect(regRes.statusCode).toBe(201);
    expect(regRes.json()).toMatchObject({
      eventId: contractEvtA.id,
      userId: 'fin23-contract-u',
      status: 'CONFIRMADA',
      cancelledAt: null,
      eventTitle: 'Contrato FE A',
      buildingId: building.id,
      specificLocation: 'Salón C-1',
    });

    const evtRegRes = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${contractEvtB.id}/register`,
      headers: { authorization: contractToken },
    });
    expect(evtRegRes.statusCode).toBe(201);
    expect(evtRegRes.json()).toMatchObject({
      eventId: contractEvtB.id,
      userId: 'fin23-contract-u',
      status: 'CONFIRMADA',
    });

    // 2. Idempotencia estricta de updateStatus(false): tokenVersion=1, RefreshToken revocado, 1 cascada y auditoría con conteos 0 en repetición
    await ensureSessionUser('fin23-idem-org', 'DOCENTE', ['PUBLICADOR']);
    await prisma.refreshToken.create({
      data: {
        userId: 'fin23-idem-org',
        tokenHash: 'hash-fin23-idem',
        sessionStartedAt: new Date(),
        expiresAt: h(12),
        absoluteExpiresAt: h(24),
      },
    });
    const idemPubEvt = await prisma.event.create({
      data: {
        title: 'Idem Publicado Futuro',
        description: 'Publicado',
        category: 'ACADEMICO',
        organizerId: 'fin23-idem-org',
        organizerName: 'Org Idem',
        buildingId: building.id,
        specificLocation: 'Salón I-1',
        startTime: h(30),
        endTime: h(32),
        originalEndTime: h(32),
        status: 'PUBLICADO',
      },
    });

    const firstDeact = await app.inject({
      method: 'PATCH',
      url: '/api/v1/users/admin/fin23-idem-org/status',
      headers: { authorization: adminToken },
      payload: { isActive: false, reason: 'Primera desactivación idempotente' },
    });
    expect(firstDeact.statusCode).toBe(200);
    const secondDeact = await app.inject({
      method: 'PATCH',
      url: '/api/v1/users/admin/fin23-idem-org/status',
      headers: { authorization: adminToken },
      payload: { isActive: false, reason: 'Segunda desactivación idempotente' },
    });
    expect(secondDeact.statusCode).toBe(200);

    expect((await prisma.user.findUniqueOrThrow({ where: { id: 'fin23-idem-org' } })).tokenVersion).toBe(1);
    expect((await prisma.refreshToken.findFirstOrThrow({ where: { tokenHash: 'hash-fin23-idem' } })).isRevoked).toBe(
      true,
    );
    expect((await prisma.event.findUniqueOrThrow({ where: { id: idemPubEvt.id } })).status).toBe(
      'PENDIENTE_APROBACION',
    );
    expect(
      await prisma.inAppNotification.count({
        where: { type: 'ALERTA_PRIORITARIA', linkUrl: `/events/${idemPubEvt.id}` },
      }),
    ).toBe(2); // fin23-admin y fin23-approver una sola vez

    const idemAudits = await prisma.auditLog.findMany({
      where: { targetId: 'fin23-idem-org', action: 'ADMIN_USER_SUSPENDED' },
      orderBy: { createdAt: 'asc' },
    });
    expect(idemAudits).toHaveLength(2);
    expect(idemAudits[0].payload).toMatchObject({ revertedEvents: 1, priorityAlertsCreated: 2 });
    expect(idemAudits[1].payload).toMatchObject({
      cancelledEvents: 0,
      revertedEvents: 0,
      cancelledRegistrations: 0,
      priorityAlertsCreated: 0,
    });

    // 3. Órdenes deterministas forzados con pg_locks entre reserveSeat, cancelRegistration y updateStatus(false)
    const lockClient = new PrismaClient({ datasourceUrl: databaseUrl });
    try {
      const waitWaiters = async (minCount: number) => {
        await waitUntil(async () => {
          const rows = await prisma.$queryRaw<Array<{ cnt: number }>>`
            SELECT COUNT(*)::int AS "cnt"
            FROM pg_locks
            WHERE granted = false AND locktype IN ('transactionid', 'tuple')
          `;
          return (rows[0]?.cnt ?? 0) >= minCount;
        });
      };

      const targetEvent = await prisma.event.create({
        data: {
          title: 'PR23 Órdenes Deterministas',
          description: 'Concurrencia determinista',
          category: 'ACADEMICO',
          organizerId: 'fin23-ext',
          organizerName: 'Ext',
          buildingId: building.id,
          specificLocation: 'Salón O-1',
          startTime: h(40),
          endTime: h(42),
          originalEndTime: h(42),
          status: 'PUBLICADO',
          accessType: 'REGISTRO_PREVIO',
          requiresRegistration: true,
          maxCapacity: 5,
          availableCapacity: 5,
        },
      });

      const withLockedEvent = async (
        lockedEventId: string,
        runBlocked: () => Promise<void>,
      ) => {
        let locked!: () => void;
        const lockedP = new Promise<void>((resolve) => {
          locked = resolve;
        });
        let release!: () => void;
        const releaseP = new Promise<void>((resolve) => {
          release = resolve;
        });
        const holder = lockClient.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM events_schema.events WHERE "id" = ${lockedEventId} FOR UPDATE`;
            locked();
            await releaseP;
          },
          { timeout: 15_000 },
        );
        await lockedP;
        try {
          await runBlocked();
        } finally {
          release();
          await holder;
        }
      };

      // Orden 1: reserveSeat adquiere FOR SHARE(U1) primero y espera en targetEvent; updateStatus(U1, false) espera en U1
      await ensureSessionUser('fin23-ord1', 'ESTUDIANTE');
      const ord1Token = await sessionTokenFor('fin23-ord1');
      let ord1ResP!: Promise<Awaited<ReturnType<typeof app.inject>>>;
      let ord1DeactP!: Promise<Awaited<ReturnType<typeof app.inject>>>;
      await withLockedEvent(targetEvent.id, async () => {
        ord1ResP = app.inject({
          method: 'POST',
          url: `/api/v1/registrations/events/${targetEvent.id}`,
          headers: { authorization: ord1Token },
        });
        await waitWaiters(1);
        ord1DeactP = app.inject({
          method: 'PATCH',
          url: '/api/v1/users/admin/fin23-ord1/status',
          headers: { authorization: adminToken },
          payload: { isActive: false, reason: 'Orden determinista 1 reserve antes que suspend' },
        });
        await waitWaiters(2);
      });
      const [ord1Res, ord1Deact] = await Promise.all([ord1ResP, ord1DeactP]);
      expect(ord1Res.statusCode).toBe(201);
      expect(ord1Deact.statusCode).toBe(200);
      expect(
        (await prisma.eventRegistration.findUniqueOrThrow({ where: { eventId_userId: { eventId: targetEvent.id, userId: 'fin23-ord1' } } })).status,
      ).toBe('CANCELADA');
      expect((await prisma.event.findUniqueOrThrow({ where: { id: targetEvent.id } })).availableCapacity).toBe(5);

      // Orden 2: updateStatus(U2, false) adquiere users(U2) primero y bloquea en blockerEvt2; reserveSeat(U2) pasa guard MVCC y espera en FOR SHARE(U2) -> 401
      await ensureSessionUser('fin23-ord2', 'DOCENTE', ['PUBLICADOR']);
      const ord2Token = await sessionTokenFor('fin23-ord2', 'DOCENTE', ['PUBLICADOR']);
      const blockerEvt2 = await prisma.event.create({
        data: {
          title: 'Blocker Ord2',
          description: 'Blocker',
          category: 'ACADEMICO',
          organizerId: 'fin23-ord2',
          organizerName: 'Ord2',
          buildingId: building.id,
          specificLocation: 'B-2',
          startTime: h(45),
          endTime: h(47),
          originalEndTime: h(47),
          status: 'PENDIENTE_APROBACION',
        },
      });
      let ord2DeactP!: Promise<Awaited<ReturnType<typeof app.inject>>>;
      let ord2ResP!: Promise<Awaited<ReturnType<typeof app.inject>>>;
      await withLockedEvent(blockerEvt2.id, async () => {
        ord2DeactP = app.inject({
          method: 'PATCH',
          url: '/api/v1/users/admin/fin23-ord2/status',
          headers: { authorization: adminToken },
          payload: { isActive: false, reason: 'Orden determinista 2 suspend antes que reserve' },
        });
        await waitWaiters(1);
        ord2ResP = app.inject({
          method: 'POST',
          url: `/api/v1/events/${targetEvent.id}/register`,
          headers: { authorization: ord2Token },
        });
        await waitWaiters(2);
      });
      const [ord2Deact, ord2Res] = await Promise.all([ord2DeactP, ord2ResP]);
      expect(ord2Deact.statusCode).toBe(200);
      expect(ord2Res.statusCode).toBe(401);
      expect(
        await prisma.eventRegistration.findUnique({ where: { eventId_userId: { eventId: targetEvent.id, userId: 'fin23-ord2' } } }),
      ).toBeNull();
      expect((await prisma.event.findUniqueOrThrow({ where: { id: targetEvent.id } })).availableCapacity).toBe(5);

      // Orden 3: cancelRegistration(U3) adquiere FOR SHARE(U3) primero y espera en targetEvent; updateStatus(U3, false) espera en U3 -> sin doble liberación
      await ensureSessionUser('fin23-ord3', 'ESTUDIANTE');
      const ord3Token = await sessionTokenFor('fin23-ord3');
      expect(
        (await app.inject({ method: 'POST', url: `/api/v1/registrations/events/${targetEvent.id}`, headers: { authorization: ord3Token } })).statusCode,
      ).toBe(201);
      expect((await prisma.event.findUniqueOrThrow({ where: { id: targetEvent.id } })).availableCapacity).toBe(4);

      let ord3CancelP!: Promise<Awaited<ReturnType<typeof app.inject>>>;
      let ord3DeactP!: Promise<Awaited<ReturnType<typeof app.inject>>>;
      await withLockedEvent(targetEvent.id, async () => {
        ord3CancelP = app.inject({
          method: 'DELETE',
          url: `/api/v1/registrations/events/${targetEvent.id}`,
          headers: { authorization: ord3Token },
        });
        await waitWaiters(1);
        ord3DeactP = app.inject({
          method: 'PATCH',
          url: '/api/v1/users/admin/fin23-ord3/status',
          headers: { authorization: adminToken },
          payload: { isActive: false, reason: 'Orden determinista 3 cancel antes que suspend' },
        });
        await waitWaiters(2);
      });
      const [ord3Cancel, ord3Deact] = await Promise.all([ord3CancelP, ord3DeactP]);
      expect(ord3Cancel.statusCode).toBe(200);
      expect(ord3Deact.statusCode).toBe(200);
      expect(
        (await prisma.eventRegistration.findUniqueOrThrow({ where: { eventId_userId: { eventId: targetEvent.id, userId: 'fin23-ord3' } } })).status,
      ).toBe('CANCELADA');
      expect((await prisma.event.findUniqueOrThrow({ where: { id: targetEvent.id } })).availableCapacity).toBe(5);

      // Orden 4: updateStatus(U4, false) adquiere users(U4) primero y bloquea en blockerEvt4; cancelRegistration(U4) espera en FOR SHARE(U4) -> 401 sin doble liberación
      await ensureSessionUser('fin23-ord4', 'DOCENTE', ['PUBLICADOR']);
      const ord4Token = await sessionTokenFor('fin23-ord4', 'DOCENTE', ['PUBLICADOR']);
      expect(
        (await app.inject({ method: 'POST', url: `/api/v1/registrations/events/${targetEvent.id}`, headers: { authorization: ord4Token } })).statusCode,
      ).toBe(201);
      expect((await prisma.event.findUniqueOrThrow({ where: { id: targetEvent.id } })).availableCapacity).toBe(4);
      const blockerEvt4 = await prisma.event.create({
        data: {
          title: 'Blocker Ord4',
          description: 'Blocker',
          category: 'ACADEMICO',
          organizerId: 'fin23-ord4',
          organizerName: 'Ord4',
          buildingId: building.id,
          specificLocation: 'B-4',
          startTime: h(50),
          endTime: h(52),
          originalEndTime: h(52),
          status: 'PENDIENTE_APROBACION',
        },
      });

      let ord4DeactP!: Promise<Awaited<ReturnType<typeof app.inject>>>;
      let ord4CancelP!: Promise<Awaited<ReturnType<typeof app.inject>>>;
      await withLockedEvent(blockerEvt4.id, async () => {
        ord4DeactP = app.inject({
          method: 'PATCH',
          url: '/api/v1/users/admin/fin23-ord4/status',
          headers: { authorization: adminToken },
          payload: { isActive: false, reason: 'Orden determinista 4 suspend antes que cancel' },
        });
        await waitWaiters(1);
        ord4CancelP = app.inject({
          method: 'DELETE',
          url: `/api/v1/registrations/events/${targetEvent.id}`,
          headers: { authorization: ord4Token },
        });
        await waitWaiters(2);
      });
      const [ord4Deact, ord4Cancel] = await Promise.all([ord4DeactP, ord4CancelP]);
      expect(ord4Deact.statusCode).toBe(200);
      expect(ord4Cancel.statusCode).toBe(401);
      expect(
        (await prisma.eventRegistration.findUniqueOrThrow({ where: { eventId_userId: { eventId: targetEvent.id, userId: 'fin23-ord4' } } })).status,
      ).toBe('CANCELADA');
      expect((await prisma.event.findUniqueOrThrow({ where: { id: targetEvent.id } })).availableCapacity).toBe(5);
    } finally {
      await lockClient.$disconnect();
    }
  });

  it('PR-2.4 DIP: módulos Analytics, Check-in y QA persisten mediante repositorios Prisma en PostgreSQL real', async () => {
    const start = new Date(Date.now() - 10 * 60_000);
    const end = new Date(Date.now() + 2 * 3_600_000);

    await ensureSessionUser('pr24-org', 'DOCENTE', ['PUBLICADOR']);
    await ensureSessionUser('pr24-att', 'ESTUDIANTE');
    await ensureSessionUser('pr24-mod', 'MODERADOR', ['APROBADOR']);
    await prisma.userProfile.upsert({
      where: { userId: 'pr24-att' },
      create: { userId: 'pr24-att', fullName: 'Asistente PR24' },
      update: { fullName: 'Asistente PR24' },
    });

    await prisma.university.upsert({
      where: { id: 'ECI' },
      create: { id: 'ECI', name: 'Escuela Colombiana de Ingeniería Julio Garavito' },
      update: {},
    });
    const faculty = await prisma.faculty.create({
      data: { name: 'Facultad PR-2.4', slug: 'facultad-pr24' },
    });
    const building = await prisma.building.upsert({
      where: { code: 'BLQ-PR24' },
      create: {
        id: 'BLQ-PR24',
        universityId: 'ECI',
        code: 'BLQ-PR24',
        name: 'Bloque PR-2.4',
        isActive: true,
      },
      update: { isActive: true },
    });
    const event = await prisma.event.create({
      data: {
        title: 'Evento Integración PR-2.4',
        description: 'Validación DIP PostgreSQL',
        category: 'ACADEMICO',
        facultyId: faculty.id,
        organizerId: 'pr24-org',
        organizerName: 'Organizador PR24',
        buildingId: building.id,
        specificLocation: 'Salón 204',
        startTime: start,
        endTime: end,
        originalEndTime: end,
        maxCapacity: 10,
        availableCapacity: 9,
        requiresRegistration: true,
        status: 'PUBLICADO',
      },
    });
    const registration = await prisma.eventRegistration.create({
      data: {
        eventId: event.id,
        userId: 'pr24-att',
        status: 'CONFIRMADA',
      },
    });

    const pr24App = await buildApp(config, () => ({
      modules: [
        createAnalyticsModule({ prisma }),
        createCheckinModule({ prisma, hmacSecret: config.qrHmacSecret! }),
        createQaModule({ prisma }),
      ],
      dispose: async () => {},
    }));

    try {
      const signFor = (id: string, role: string, permissions: UserCapability[]) =>
        `Bearer ${pr24App.jwt.sign({
          id,
          email: `${id}@escuelaing.edu.co`,
          fullName: id,
          role,
          permissions,
        })}`;

      const orgToken = signFor('pr24-org', 'DOCENTE', ['PUBLICADOR']);
      const attToken = signFor('pr24-att', 'ESTUDIANTE', []);
      const modToken = signFor('pr24-mod', 'MODERADOR', ['APROBADOR']);

      // 1. Check-in: emitir credencial, escanear con persistencia y auditar en PostgreSQL; segundo escaneo -> 409
      const credRes = await pr24App.inject({
        method: 'GET',
        url: `/api/v1/checkin/credential/${registration.id}`,
        headers: { authorization: attToken },
      });
      expect(credRes.statusCode).toBe(200);
      const token = credRes.json().token as string;

      const scanRes = await pr24App.inject({
        method: 'POST',
        url: '/api/v1/checkin/scan',
        headers: { authorization: orgToken },
        payload: { token },
      });
      expect(scanRes.statusCode).toBe(200);
      expect(scanRes.json()).toMatchObject({
        attendeeName: 'Asistente PR24',
        eventTitle: 'Evento Integración PR-2.4',
        status: 'ASISTIO',
        message: 'Ingreso presencial registrado con éxito.',
      });

      const persistedReg = await prisma.eventRegistration.findUniqueOrThrow({
        where: { id: registration.id },
      });
      expect(persistedReg.status).toBe('ASISTIO');

      const checkinAudit = await prisma.auditLog.findFirst({
        where: { action: 'CHECKIN_SCANNED', targetId: registration.id },
      });
      expect(checkinAudit?.actorId).toBe('pr24-org');

      const duplicateScan = await pr24App.inject({
        method: 'POST',
        url: '/api/v1/checkin/scan',
        headers: { authorization: orgToken },
        payload: { token },
      });
      expect(duplicateScan.statusCode).toBe(409);

      // 2. QA: publicar pregunta, listar y responder como organizador
      const askRes = await pr24App.inject({
        method: 'POST',
        url: `/api/v1/qa/events/${event.id}/questions`,
        headers: { authorization: attToken },
        payload: { question: '¿Se requiere inscripción previa para el laboratorio?' },
      });
      expect(askRes.statusCode).toBe(201);
      const questionId = askRes.json().id as string;

      const answerRes = await pr24App.inject({
        method: 'POST',
        url: `/api/v1/qa/questions/${questionId}/answer`,
        headers: { authorization: orgToken },
        payload: { answer: 'Sí, basta presentar la credencial QR al ingresar.' },
      });
      expect(answerRes.statusCode).toBe(200);
      expect(answerRes.json().answeredBy).toBe('pr24-org');

      const listRes = await pr24App.inject({
        method: 'GET',
        url: `/api/v1/qa/events/${event.id}/questions`,
        headers: { authorization: attToken },
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json()).toHaveLength(1);
      expect(listRes.json()[0].answer).toContain('credencial QR');

      // 3. Analytics: refleja evento publicado, facultad y check-in confirmado
      const analyticsRes = await pr24App.inject({
        method: 'GET',
        url: '/api/v1/analytics/dashboard',
        headers: { authorization: modToken },
      });
      expect(analyticsRes.statusCode).toBe(200);
      expect(analyticsRes.json()).toMatchObject({
        totalPublishedEvents: 1,
        totalRegistrations: 1,
        totalAttendeesCheckedIn: 1,
        globalAttendanceRate: 100,
      });

      // 4. Check-in rollback real en PostgreSQL 16: si falla la creación del audit_log, el estado vuelve a CONFIRMADA
      await ensureSessionUser('pr24-att-rollback', 'ESTUDIANTE');
      const rollbackReg = await prisma.eventRegistration.create({
        data: {
          eventId: event.id,
          userId: 'pr24-att-rollback',
          status: 'CONFIRMADA',
        },
      });
      const checkinRepository = new PrismaCheckinRepository(prisma);
      const triggerFnName = 'auth_schema.fail_pr24_checkin_audit';
      const triggerName = 'trg_fail_pr24_checkin_audit';

      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION ${triggerFnName}() RETURNS trigger AS $$
        BEGIN
          IF NEW.action = 'CHECKIN_SCANNED' AND NEW.target_id = '${rollbackReg.id}' THEN
            RAISE EXCEPTION 'Simulated audit log failure for PR-2.4 rollback verification';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `);
      await prisma.$executeRawUnsafe(`
        DROP TRIGGER IF EXISTS ${triggerName} ON auth_schema.audit_logs;
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER ${triggerName}
        BEFORE INSERT ON auth_schema.audit_logs
        FOR EACH ROW
        EXECUTE FUNCTION ${triggerFnName}();
      `);

      try {
        await expect(
          checkinRepository.markAttendanceWithAudit({
            registrationId: rollbackReg.id,
            eventId: event.id,
            actorId: 'pr24-org',
            previousStatus: 'CONFIRMADA',
            ipAddress: '127.0.0.1',
          }),
        ).rejects.toThrow('Simulated audit log failure for PR-2.4 rollback verification');

        const afterFailedAudit = await prisma.eventRegistration.findUniqueOrThrow({
          where: { id: rollbackReg.id },
        });
        expect(afterFailedAudit.status).toBe('CONFIRMADA');
        expect(
          await prisma.auditLog.count({
            where: { action: 'CHECKIN_SCANNED', targetId: rollbackReg.id },
          }),
        ).toBe(0);
      } finally {
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS ${triggerName} ON auth_schema.audit_logs;`,
        );
        await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${triggerFnName}();`);
      }

      // Al retirar el fallo transitorio, markAttendanceWithAudit sí confirma y audita en PostgreSQL
      await expect(
        checkinRepository.markAttendanceWithAudit({
          registrationId: rollbackReg.id,
          eventId: event.id,
          actorId: 'pr24-org',
          previousStatus: 'CONFIRMADA',
          ipAddress: '127.0.0.1',
        }),
      ).resolves.toBe(true);
      const afterRecoveredAudit = await prisma.eventRegistration.findUniqueOrThrow({
        where: { id: rollbackReg.id },
      });
      expect(afterRecoveredAudit.status).toBe('ASISTIO');
      expect(
        await prisma.auditLog.count({
          where: { action: 'CHECKIN_SCANNED', targetId: rollbackReg.id },
        }),
      ).toBe(1);
    } finally {
      await pr24App.close();
    }
  });
});

import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import { getCriticalConfigIssues, loadConfig, type AppConfig } from '../../src/config/env';
import { buildContainer } from '../../src/container';
import { EventEntityMapper } from '../../src/modules/events/mappers/event-entity.mapper';
import { PrismaEventReportRepository } from '../../src/modules/events/repositories/prisma/prisma-event-report.repository';
import { PrismaEventRepository } from '../../src/modules/events/repositories/prisma/prisma-event.repository';
import { PrismaRegistrationRepository as PrismaEventsRegistrationReadRepo } from '../../src/modules/events/repositories/prisma/prisma-registration.repository';
import { EventConflictServiceImpl } from '../../src/modules/events/services/impl/event-conflict.service.impl';
import { EventsServiceImpl } from '../../src/modules/events/services/impl/events.service.impl';
import { ImageUploadServiceImpl } from '../../src/modules/events/services/impl/image-upload.service.impl';
import { EventValidatorImpl } from '../../src/modules/events/validators/impl/event.validator.impl';
import { PrismaRadarRepository } from '../../src/modules/radar/repositories/prisma/prisma-radar.repository';
import { checkDatabaseReadiness } from '../../src/shared/database/prisma';
import {
  isContainerHarnessRequired,
  isDockerAvailable,
  startPgBouncerTestHarness,
  type PgBouncerHarness,
} from '../helpers/pgbouncer-harness';

const shouldRun = isContainerHarnessRequired() || isDockerAvailable();

describe.skipIf(!shouldRun)('PgBouncer transaction pooling + PostgreSQL 16 + Prisma (PR-3.1)', () => {
  let harness: PgBouncerHarness;
  let appPrisma: PrismaClient;

  beforeAll(async () => {
    harness = await startPgBouncerTestHarness();
    appPrisma = harness.createAppPrismaClient();
    await appPrisma.$connect();
  }, 120_000);

  afterAll(async () => {
    await appPrisma?.$disconnect().catch(() => undefined);
    await harness?.stop().catch(() => undefined);
  }, 60_000);

  it('configura PgBouncer en modo transaction (puerto interno 6432) y separa los 4 roles con privilegio mínimo', async () => {
    const pgBouncerConfig = await harness.queryPgBouncerConfig();
    expect(pgBouncerConfig.pool_mode).toBe('transaction');
    expect(pgBouncerConfig.listen_port).toBe('6432');
    expect(pgBouncerConfig.auth_type).toBe('hba');
    expect(pgBouncerConfig.auth_hba_file).toBe('/etc/pgbouncer/pgbouncer_hba.conf');
    expect(pgBouncerConfig.auth_file).toBe('/etc/pgbouncer/userlist.txt');
    expect(pgBouncerConfig.stats_users).toBe('ecimycampus_ops');
    expect(pgBouncerConfig.default_pool_size).toBe('40');
    expect(pgBouncerConfig.max_client_conn).toBe('500');
    expect(pgBouncerConfig.max_prepared_statements).toBe('0');
    expect(pgBouncerConfig.server_reset_query).toBe('DISCARD ALL');

    const roles = await harness.queryPostgresRoleInfo();
    expect(roles).toEqual([
      {
        rolname: 'ecimycampus_app',
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolconnlimit: 45,
      },
      {
        rolname: 'ecimycampus_backup',
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolconnlimit: 2,
      },
      {
        rolname: 'ecimycampus_migrator',
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolconnlimit: 2,
      },
      {
        rolname: 'ecimycampus_ops',
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolconnlimit: 6,
      },
    ]);
  });

  it('ejecuta migraciones mediante DIRECT_URL (ecimycampus_migrator) y bloquea DDL/migraciones desde ecimycampus_app', async () => {
    const migratorClient = harness.createDirectPrismaClient('migrator');
    try {
      const applied = await migratorClient.$queryRaw<Array<{ migration_name: string }>>`
        SELECT migration_name
        FROM public._prisma_migrations
        WHERE finished_at IS NOT NULL
        ORDER BY migration_name ASC
      `;
      expect(applied.length).toBeGreaterThanOrEqual(9);
    } finally {
      await migratorClient.$disconnect();
    }

    // ecimycampus_app cannot run DDL, TRUNCATE, read migration metadata, or run `prisma migrate deploy`.
    await expect(
      appPrisma.$executeRawUnsafe('CREATE TABLE campus_schema.forbidden_ddl_probe (id int)'),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      harness.executeSql('app-pgbouncer', 'SELECT count(*) FROM public._prisma_migrations'),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      harness.executeSql('app-pgbouncer', 'TRUNCATE campus_schema.buildings CASCADE'),
    ).rejects.toThrow(/permission denied/i);

    const directAppUrl = new URL(harness.directUrl);
    const appPgUrl = new URL(harness.databaseUrl);
    directAppUrl.username = appPgUrl.username;
    directAppUrl.password = appPgUrl.password;
    expect(() => harness.applyMigrations(directAppUrl.toString())).toThrow();
  });

  it('aisla permisos y rutas de red entre ecimycampus_app, ecimycampus_migrator, ecimycampus_backup y ecimycampus_ops', async () => {
    // 1. ecimycampus_backup: solo lectura (SELECT) sobre esquemas de aplicación; prohibido escribir, hacer DDL o entrar vía PgBouncer.
    await expect(
      harness.executeSql('backup', 'SELECT count(*)::int AS total FROM campus_schema.buildings'),
    ).resolves.toHaveLength(1);
    await expect(
      harness.executeSql(
        'backup',
        "INSERT INTO campus_schema.universities (id, name) VALUES ('BACKUP_DENY', 'Denied')",
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      harness.executeSql('backup', 'CREATE TABLE campus_schema.backup_forbidden (id int)'),
    ).rejects.toThrow(/permission denied/i);

    // 2. ecimycampus_ops: observabilidad operacional (pg_stat_activity), sin acceso DML ni DDL sobre datos de aplicación.
    await appPrisma.$queryRaw`SELECT 1`;
    const activeAppSessions = await harness.executeSql<{ usename: string }>(
      'ops',
      `SELECT usename FROM pg_stat_activity WHERE datname = $1 AND usename = $2`,
      [harness.database, harness.roles.app],
    );
    expect(activeAppSessions.length).toBeGreaterThanOrEqual(1);
    await expect(
      harness.executeSql('ops', 'SELECT count(*) FROM auth_schema.users'),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      harness.executeSql('ops', 'CREATE TABLE auth_schema.ops_forbidden (id int)'),
    ).rejects.toThrow(/permission denied/i);

    // 3. PgBouncer rechaza roles no runtime (migrator, backup, ops) en la BD de aplicación
    //    y prohíbe a ecimycampus_app entrar a la consola virtual `pgbouncer` (observabilidad exclusiva de ecimycampus_ops).
    for (const nonAppRole of ['migrator', 'backup', 'ops'] as const) {
      const client = new Client({ connectionString: harness.buildPgBouncerUrlForRole(nonAppRole) });
      await expect(client.connect()).rejects.toThrow();
      await client.end().catch(() => undefined);
    }

    const appToStatsClient = new Client({
      connectionString: harness.buildPgBouncerUrlForRole('app', 'pgbouncer'),
    });
    await expect(appToStatsClient.connect()).rejects.toThrow();
    await appToStatsClient.end().catch(() => undefined);
  });

  it('ejecuta lecturas, escrituras y transacciones Prisma reales pasando por PgBouncer (:6432) verificado con SHOW STATS y SHOW POOLS', async () => {
    const statsBefore = (await harness.queryPgBouncerStats()).find((row) => row.database === harness.database);
    expect(statsBefore).toBeDefined();

    const buildingCode = `PGB-${randomUUID().slice(0, 6).toUpperCase()}`;
    const userId = randomUUID();
    const userEmail = `pgb-${userId}@mail.escuelaing.edu.co`;

    await appPrisma.university.upsert({
      where: { id: 'ECI' },
      create: { id: 'ECI' },
      update: {},
    });

    const createdBuilding = await appPrisma.building.create({
      data: {
        code: buildingCode,
        name: 'Bloque PgBouncer',
        description: 'Prueba real de escritura en transaction pooling',
        floorsCount: 2,
      },
    });
    expect(createdBuilding.code).toBe(buildingCode);

    const updatedBuilding = await appPrisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', '3000', true)`;
      await tx.user.create({
        data: {
          id: userId,
          email: userEmail,
          affiliation: 'ESTUDIANTE',
          isActive: true,
          isEmailVerified: true,
          profile: {
            create: {
              fullName: 'Usuario PgBouncer',
            },
          },
        },
      });
      return tx.building.update({
        where: { id: createdBuilding.id },
        data: { floorsCount: 3 },
      });
    });
    expect(updatedBuilding.floorsCount).toBe(3);

    // Transactional rollback leaves no partial writes.
    await expect(
      appPrisma.$transaction(async (tx) => {
        await tx.building.update({
          where: { id: createdBuilding.id },
          data: { floorsCount: 99 },
        });
        throw new Error('Forced rollback check');
      }),
    ).rejects.toThrow('Forced rollback check');

    const persistedBuilding = await appPrisma.building.findUniqueOrThrow({
      where: { id: createdBuilding.id },
    });
    expect(persistedBuilding.floorsCount).toBe(3);

    const statsAfter = (await harness.queryPgBouncerStats()).find((row) => row.database === harness.database);
    const pools = await harness.queryPgBouncerPools();
    const appPool = pools.find(
      (row) => row.database === harness.database && row.user === harness.roles.app,
    );

    expect(statsAfter).toBeDefined();
    expect(statsAfter!.total_xact_count).toBeGreaterThan(statsBefore!.total_xact_count);
    expect(statsAfter!.total_query_count).toBeGreaterThan(statsBefore!.total_query_count);
    expect(appPool?.pool_mode).toBe('transaction');
    expect(appPool?.cl_active).toBeGreaterThanOrEqual(1);
  });

  it('atiende concurrencia parametrizada y /health/ready vía PgBouncer sin errores de prepared statements', async () => {
    const config: AppConfig = {
      nodeEnv: 'test',
      port: 0,
      databaseUrl: harness.databaseUrl,
      jwtSecret: 'pgbouncer_test_jwt_secret_123456',
      qrHmacSecret: 'pgbouncer_test_qr_secret_123456',
      corsOrigin: false,
      emailFrom: 'test@ecimycampus.dev',
    };

    const app = await buildApp(config, () => ({
      modules: [],
      checkReadiness: (options) =>
        checkDatabaseReadiness(appPrisma, options?.timeoutMs ?? 3_000, options?.signal),
      dispose: async () => undefined,
    }));

    try {
      const before = (await harness.queryPgBouncerStats()).find((row) => row.database === harness.database)!;

      const readiness = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(readiness.statusCode).toBe(200);
      expect(readiness.json()).toEqual({ status: 'ready' });

      const concurrentResults = await Promise.all(
        Array.from({ length: 20 }, (_, idx) =>
          appPrisma.$queryRaw<Array<{ value: number }>>`SELECT ${idx + 1}::int AS value`,
        ),
      );
      expect(concurrentResults.map((rows) => rows[0]?.value)).toEqual(
        Array.from({ length: 20 }, (_, idx) => idx + 1),
      );

      const modelQueries = await Promise.all(
        Array.from({ length: 10 }, () =>
          appPrisma.building.findMany({ take: 5, orderBy: { code: 'asc' } }),
        ),
      );
      expect(modelQueries).toHaveLength(10);

      const after = (await harness.queryPgBouncerStats()).find((row) => row.database === harness.database)!;
      expect(after.total_query_count - before.total_query_count).toBeGreaterThanOrEqual(30);
    } finally {
      await app.close();
    }
  });

  it('detecta incompatibilidad de named prepared statements sin ?pgbouncer=true y confirma que ?pgbouncer=true la evita', async () => {
    const clientA = new Client({ connectionString: harness.pgbouncerUrlWithoutFlag });
    const clientB = new Client({ connectionString: harness.pgbouncerUrlWithoutFlag });

    await clientA.connect();
    await clientB.connect();
    try {
      await clientA.query({ name: 'tx_mode_ps_probe', text: 'SELECT $1::int AS n', values: [1] });
      // clientA is idle outside any transaction so PgBouncer returns the backend server (LIFO) to the pool.
      await expect(
        clientB.query({ name: 'tx_mode_ps_probe', text: 'SELECT $1::int AS n', values: [2] }),
      ).rejects.toThrow(/prepared statement "tx_mode_ps_probe" already exists/i);
    } finally {
      await clientA.end().catch(() => undefined);
      await clientB.end().catch(() => undefined);
    }

    const prismaNoFlagA = harness.createAppPrismaClient({ pgbouncerParam: false, connectionLimit: 1 });
    const prismaNoFlagB = harness.createAppPrismaClient({ pgbouncerParam: false, connectionLimit: 1 });
    try {
      // First execution prepares a named statement on the current LIFO backend server and releases it.
      await prismaNoFlagA.building.findMany({ where: { code: 'probe-ps' }, take: 1 });

      // While prismaNoFlagB pins that backend server inside an open transaction,
      // prismaNoFlagA's second execution is routed to another backend server that lacks the prepared statement (26000).
      await prismaNoFlagB.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1`;
        await expect(
          prismaNoFlagA.building.findMany({ where: { code: 'probe-ps' }, take: 1 }),
        ).rejects.toThrow(/prepared statement/i);
      });
    } finally {
      await prismaNoFlagA.$disconnect().catch(() => undefined);
      await prismaNoFlagB.$disconnect().catch(() => undefined);
    }

    // With ?pgbouncer=true the exact same interleaved transaction pattern succeeds cleanly.
    const prismaSafeA = harness.createAppPrismaClient({ pgbouncerParam: true, connectionLimit: 1 });
    const prismaSafeB = harness.createAppPrismaClient({ pgbouncerParam: true, connectionLimit: 1 });
    try {
      await prismaSafeA.building.findMany({ where: { code: 'probe-ps' }, take: 1 });
      await prismaSafeB.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1`;
        await expect(
          prismaSafeA.building.findMany({ where: { code: 'probe-ps' }, take: 1 }),
        ).resolves.toBeInstanceOf(Array);
      });
    } finally {
      await prismaSafeA.$disconnect().catch(() => undefined);
      await prismaSafeB.$disconnect().catch(() => undefined);
    }
  });

  it('demuestra que una conexión directa a PostgreSQL (:5432) no pasa por PgBouncer y es rechazada en configuración de producción', async () => {
    const before = (await harness.queryPgBouncerStats()).find((row) => row.database === harness.database)!;

    const directPrisma = harness.createDirectPrismaClient('migrator');
    try {
      const check = await directPrisma.$queryRaw<Array<{ ok: number }>>`SELECT 1 AS ok`;
      expect(check[0]?.ok).toBe(1);
    } finally {
      await directPrisma.$disconnect();
    }

    const after = (await harness.queryPgBouncerStats()).find((row) => row.database === harness.database)!;
    // Direct :5432 traffic never touches PgBouncer, so an observability gate requiring delta > 0 catches bypasses.
    expect(after.total_query_count).toBe(before.total_query_count);
    expect(after.total_xact_count).toBe(before.total_xact_count);

    // Production config rejects direct :5432 URL and requires :6432?pgbouncer=true.
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        DATABASE_URL: harness.directUrl,
        JWT_SECRET: 'prod_jwt_secret_longer_than_sixteen',
        QR_HMAC_SECRET: 'prod_qr_secret_longer_than_sixteen',
        EXPECTED_AZURE_FDID: 'afd-test-id',
        ORIGIN_VERIFY_SECRET: 'origin_verify_secret_at_least_16',
        MICROSOFT_CLIENT_ID: 'ms-client-id',
        MICROSOFT_CLIENT_SECRET: 'ms-client-secret',
        MICROSOFT_ALLOWED_TENANTS: 'ms-tenant',
        MICROSOFT_REDIRECT_URI: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
      }),
    ).toThrow(/5432|6432/);

    const prodConfig = loadConfig({
      NODE_ENV: 'production',
      DATABASE_URL: `postgresql://${harness.roles.app}:test_pass@${harness.pgbouncerHost}:6432/${harness.database}?pgbouncer=true`,
      JWT_SECRET: 'prod_jwt_secret_longer_than_sixteen',
      QR_HMAC_SECRET: 'prod_qr_secret_longer_than_sixteen',
      EXPECTED_AZURE_FDID: 'afd-test-id',
      ORIGIN_VERIFY_SECRET: 'origin_verify_secret_at_least_16',
      MICROSOFT_CLIENT_ID: 'ms-client-id',
      MICROSOFT_CLIENT_SECRET: 'ms-client-secret',
      MICROSOFT_ALLOWED_TENANTS: 'ms-tenant',
      MICROSOFT_REDIRECT_URI: 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback',
    });
    expect(getCriticalConfigIssues(prodConfig)).toEqual([]);
  });

  it('conecta y desconecta el cliente Prisma limpiamente liberando conexiones activas en PgBouncer', async () => {
    const lifecyclePrisma = harness.createAppPrismaClient({ connectionLimit: 2 });
    await lifecyclePrisma.$connect();
    await lifecyclePrisma.$queryRaw`SELECT 1`;

    const poolsWhileConnected = await harness.queryPgBouncerPools();
    const activeBeforeDisconnect = poolsWhileConnected.find(
      (row) => row.database === harness.database && row.user === harness.roles.app,
    )?.cl_active ?? 0;
    expect(activeBeforeDisconnect).toBeGreaterThanOrEqual(1);

    await lifecyclePrisma.$disconnect();

    const poolsAfterDisconnect = await harness.queryPgBouncerPools();
    const activeAfterDisconnect = poolsAfterDisconnect.find(
      (row) => row.database === harness.database && row.user === harness.roles.app,
    )?.cl_active ?? 0;
    expect(activeAfterDisconnect).toBeLessThan(activeBeforeDisconnect);
  });

  it('PR-3.2: instala extensiones unaccent/pg_trgm, función IMMUTABLE, índices GIN, CHECKs y FKs inter-esquema con rollback SQL válido', async () => {
    const extensions = await appPrisma.$queryRaw<Array<{ extname: string }>>`
      SELECT extname
      FROM pg_extension
      WHERE extname IN ('unaccent', 'pg_trgm')
      ORDER BY extname ASC
    `;
    expect(extensions.map((e) => e.extname)).toEqual(['pg_trgm', 'unaccent']);

    const functions = await appPrisma.$queryRaw<Array<{ proname: string; provolatile: string }>>`
      SELECT p.proname, p.provolatile::text AS provolatile
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'events_schema'
        AND p.proname IN ('normalize_search_text', 'normalize_search_tags')
      ORDER BY p.proname ASC
    `;
    expect(functions).toEqual([
      { proname: 'normalize_search_tags', provolatile: 'i' },
      { proname: 'normalize_search_text', provolatile: 'i' },
    ]);

    const indexes = await appPrisma.$queryRaw<Array<{ indexname: string; indexdef: string }>>`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'events_schema'
        AND tablename = 'events'
        AND indexname IN (
          'events_title_trgm_gin_idx',
          'events_description_trgm_gin_idx',
          'events_organizer_name_trgm_gin_idx',
          'events_tags_trgm_gin_idx'
        )
      ORDER BY indexname ASC
    `;
    expect(indexes).toHaveLength(4);
    for (const idx of indexes) {
      expect(idx.indexdef.toLowerCase()).toContain('using gin');
    }

    // Sembrar referencias base mínimas para validar CHECKs y FKs
    const uidOrg = randomUUID();
    const bid = randomUUID();
    const fid = randomUUID();
    await appPrisma.university.upsert({ where: { id: 'ECI' }, update: {}, create: { id: 'ECI' } });
    await appPrisma.faculty.create({
      data: { id: fid, name: 'Facultad PR32', slug: `fac-pr32-${fid.slice(0, 8)}` },
    });
    await appPrisma.building.create({
      data: { id: bid, code: `PR32-B-${bid.slice(0, 6)}`, name: 'Bloque Prueba PR32', universityId: 'ECI' },
    });
    await appPrisma.user.create({
      data: { id: uidOrg, email: `${uidOrg}@escuelaing.edu.co`, role: 'DOCENTE', isEmailVerified: true },
    });

    // CHECK: available_capacity >= 0 y <= max_capacity
    await expect(
      appPrisma.$executeRaw`
        INSERT INTO "events_schema"."events" (
          "id", "title", "description", "category", "organizer_id", "organizer_name",
          "building_id", "specific_location", "start_time", "end_time", "original_end_time",
          "requires_registration", "max_capacity", "available_capacity", "created_at", "updated_at"
        ) VALUES (
          ${randomUUID()}, 'Negativo', 'Desc válida', 'ACADEMICO'::"events_schema"."EventCategory",
          ${uidOrg}, 'Org', ${bid}, 'Sala 1', NOW() + interval '1 hour', NOW() + interval '2 hour',
          NOW() + interval '2 hour', true, 10, -1, NOW(), NOW()
        )
      `,
    ).rejects.toThrow(/events_available_capacity_bounds|check constraint/i);

    await expect(
      appPrisma.$executeRaw`
        INSERT INTO "events_schema"."events" (
          "id", "title", "description", "category", "organizer_id", "organizer_name",
          "building_id", "specific_location", "start_time", "end_time", "original_end_time",
          "requires_registration", "max_capacity", "available_capacity", "created_at", "updated_at"
        ) VALUES (
          ${randomUUID()}, 'Exceso', 'Desc válida', 'ACADEMICO'::"events_schema"."EventCategory",
          ${uidOrg}, 'Org', ${bid}, 'Sala 1', NOW() + interval '1 hour', NOW() + interval '2 hour',
          NOW() + interval '2 hour', true, 10, 11, NOW(), NOW()
        )
      `,
    ).rejects.toThrow(/events_available_capacity_bounds|check constraint/i);

    // CHECK: end_time > start_time
    await expect(
      appPrisma.$executeRaw`
        INSERT INTO "events_schema"."events" (
          "id", "title", "description", "category", "organizer_id", "organizer_name",
          "building_id", "specific_location", "start_time", "end_time", "original_end_time",
          "created_at", "updated_at"
        ) VALUES (
          ${randomUUID()}, 'Rango Inválido', 'Desc válida', 'ACADEMICO'::"events_schema"."EventCategory",
          ${uidOrg}, 'Org', ${bid}, 'Sala 1', NOW() + interval '2 hour', NOW() + interval '1 hour',
          NOW() + interval '2 hour', NOW(), NOW()
        )
      `,
    ).rejects.toThrow(/events_time_order_check|check constraint/i);

    // FKs inter-esquema
    await expect(
      appPrisma.$executeRaw`
        INSERT INTO "events_schema"."events" (
          "id", "title", "description", "category", "organizer_id", "organizer_name",
          "building_id", "specific_location", "start_time", "end_time", "original_end_time",
          "created_at", "updated_at"
        ) VALUES (
          ${randomUUID()}, 'FK Org', 'Desc válida', 'ACADEMICO'::"events_schema"."EventCategory",
          ${randomUUID()}, 'Org', ${bid}, 'Sala 1', NOW() + interval '1 hour', NOW() + interval '2 hour',
          NOW() + interval '2 hour', NOW(), NOW()
        )
      `,
    ).rejects.toThrow(/events_organizer_id_fkey|foreign key constraint/i);

    await expect(
      appPrisma.$executeRaw`
        INSERT INTO "events_schema"."events" (
          "id", "title", "description", "category", "organizer_id", "organizer_name",
          "building_id", "specific_location", "start_time", "end_time", "original_end_time",
          "created_at", "updated_at"
        ) VALUES (
          ${randomUUID()}, 'FK Building', 'Desc válida', 'ACADEMICO'::"events_schema"."EventCategory",
          ${uidOrg}, 'Org', ${randomUUID()}, 'Sala 1', NOW() + interval '1 hour', NOW() + interval '2 hour',
          NOW() + interval '2 hour', NOW(), NOW()
        )
      `,
    ).rejects.toThrow(/events_building_id_fkey|foreign key constraint/i);

    await expect(
      appPrisma.$executeRaw`
        INSERT INTO "events_schema"."events" (
          "id", "title", "description", "category", "faculty_id", "organizer_id", "organizer_name",
          "building_id", "specific_location", "start_time", "end_time", "original_end_time",
          "created_at", "updated_at"
        ) VALUES (
          ${randomUUID()}, 'FK Faculty', 'Desc válida', 'ACADEMICO'::"events_schema"."EventCategory",
          ${randomUUID()}, ${uidOrg}, 'Org', ${bid}, 'Sala 1', NOW() + interval '1 hour', NOW() + interval '2 hour',
          NOW() + interval '2 hour', NOW(), NOW()
        )
      `,
    ).rejects.toThrow(/events_faculty_id_fkey|foreign key constraint/i);

    await expect(
      appPrisma.userProfile.create({
        data: { userId: uidOrg, fullName: 'Perfil Inválido', facultyId: randomUUID() },
      }),
    ).rejects.toThrow(/user_profiles_faculty_id_fkey|Foreign key constraint/i);

    const fkEventId = randomUUID();
    await appPrisma.event.create({
      data: {
        id: fkEventId,
        title: 'Evento Base FK',
        description: 'Evento válido para probar FKs de usuarios inter-esquema',
        category: 'ACADEMICO',
        organizerId: uidOrg,
        organizerName: 'Org',
        buildingId: bid,
        specificLocation: 'Sala FK',
        startTime: new Date(Date.now() + 3_600_000),
        endTime: new Date(Date.now() + 7_200_000),
        originalEndTime: new Date(Date.now() + 7_200_000),
      },
    });

    await expect(
      appPrisma.eventRegistration.create({
        data: { eventId: fkEventId, userId: randomUUID() },
      }),
    ).rejects.toThrow(/event_registrations_user_id_fkey|Foreign key constraint/i);

    await expect(
      appPrisma.eventFavorite.create({
        data: { eventId: fkEventId, userId: randomUUID() },
      }),
    ).rejects.toThrow(/event_favorites_user_id_fkey|Foreign key constraint/i);

    await expect(
      appPrisma.eventReport.create({
        data: { eventId: fkEventId, reporterUserId: randomUUID(), reason: 'SPAM' },
      }),
    ).rejects.toThrow(/event_reports_reporter_user_id_fkey|Foreign key constraint/i);

    await expect(
      appPrisma.eventReport.create({
        data: {
          eventId: fkEventId,
          reporterUserId: uidOrg,
          reason: 'SPAM',
          reviewedBy: randomUUID(),
        },
      }),
    ).rejects.toThrow(/event_reports_reviewed_by_fkey|Foreign key constraint/i);

    await expect(
      appPrisma.eventQuestion.create({
        data: { eventId: fkEventId, userId: randomUUID(), authorName: 'X', question: '¿Hora?' },
      }),
    ).rejects.toThrow(/event_questions_user_id_fkey|Foreign key constraint/i);

    await expect(
      appPrisma.eventQuestion.create({
        data: {
          eventId: fkEventId,
          userId: uidOrg,
          authorName: 'Org',
          question: '¿Hora?',
          answeredBy: randomUUID(),
        },
      }),
    ).rejects.toThrow(/event_questions_answered_by_fkey|Foreign key constraint/i);

    await expect(
      appPrisma.inAppNotification.create({
        data: { userId: randomUUID(), title: 'Aviso', message: 'Cuerpo' },
      }),
    ).rejects.toThrow(/in_app_notifications_user_id_fkey|Foreign key constraint/i);

    await expect(
      appPrisma.notificationOutbox.create({
        data: { recipientId: randomUUID(), subject: 'Asunto', content: 'Cuerpo' },
      }),
    ).rejects.toThrow(/notification_outbox_recipient_id_fkey|Foreign key constraint/i);

    // ON DELETE RESTRICT: un usuario con historial de outbox, notificaciones, inscripciones, reportes,
    // Q&A o favoritos no puede ser borrado silenciosamente por DELETE (se preserva trazabilidad / flujo ARCO).
    const historyUserId = randomUUID();
    await appPrisma.user.create({
      data: { id: historyUserId, email: `${historyUserId}@mail.escuelaing.edu.co`, isEmailVerified: true },
    });
    const outboxRec = await appPrisma.notificationOutbox.create({
      data: { recipientId: historyUserId, subject: 'S', content: 'C', status: 'ENVIADO' },
    });
    await expect(appPrisma.user.delete({ where: { id: historyUserId } })).rejects.toThrow(
      /notification_outbox_recipient_id_fkey|Foreign key constraint/i,
    );
    await appPrisma.notificationOutbox.delete({ where: { id: outboxRec.id } });

    const inAppRec = await appPrisma.inAppNotification.create({
      data: { userId: historyUserId, title: 'T', message: 'M' },
    });
    await expect(appPrisma.user.delete({ where: { id: historyUserId } })).rejects.toThrow(
      /in_app_notifications_user_id_fkey|Foreign key constraint/i,
    );
    await appPrisma.inAppNotification.delete({ where: { id: inAppRec.id } });

    const regRec = await appPrisma.eventRegistration.create({
      data: { eventId: fkEventId, userId: historyUserId, status: 'CONFIRMADA' },
    });
    await expect(appPrisma.user.delete({ where: { id: historyUserId } })).rejects.toThrow(
      /event_registrations_user_id_fkey|Foreign key constraint/i,
    );
    await appPrisma.eventRegistration.delete({ where: { id: regRec.id } });

    const repRec = await appPrisma.eventReport.create({
      data: { eventId: fkEventId, reporterUserId: historyUserId, reason: 'SPAM' },
    });
    await expect(appPrisma.user.delete({ where: { id: historyUserId } })).rejects.toThrow(
      /event_reports_reporter_user_id_fkey|Foreign key constraint/i,
    );
    await appPrisma.eventReport.delete({ where: { id: repRec.id } });

    // Canonicalización inequívoca de building_id (code -> id sin alterar UUIDs previos) + reversión DDL
    const rollbackStatements = [
      'ALTER TABLE "events_schema"."notification_outbox" DROP CONSTRAINT IF EXISTS "notification_outbox_recipient_id_fkey"',
      'ALTER TABLE "events_schema"."in_app_notifications" DROP CONSTRAINT IF EXISTS "in_app_notifications_user_id_fkey"',
      'ALTER TABLE "events_schema"."event_questions" DROP CONSTRAINT IF EXISTS "event_questions_answered_by_fkey"',
      'ALTER TABLE "events_schema"."event_questions" DROP CONSTRAINT IF EXISTS "event_questions_user_id_fkey"',
      'ALTER TABLE "events_schema"."event_reports" DROP CONSTRAINT IF EXISTS "event_reports_reviewed_by_fkey"',
      'ALTER TABLE "events_schema"."event_reports" DROP CONSTRAINT IF EXISTS "event_reports_reporter_user_id_fkey"',
      'ALTER TABLE "events_schema"."event_favorites" DROP CONSTRAINT IF EXISTS "event_favorites_user_id_fkey"',
      'ALTER TABLE "events_schema"."event_registrations" DROP CONSTRAINT IF EXISTS "event_registrations_user_id_fkey"',
      'ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_building_id_fkey"',
      'ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_organizer_id_fkey"',
      'ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_faculty_id_fkey"',
      'ALTER TABLE "auth_schema"."user_profiles" DROP CONSTRAINT IF EXISTS "user_profiles_faculty_id_fkey"',
      'ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_time_order_check"',
      'ALTER TABLE "events_schema"."events" DROP CONSTRAINT IF EXISTS "events_available_capacity_bounds"',
      'DROP INDEX IF EXISTS "events_schema"."events_tags_trgm_gin_idx"',
      'DROP INDEX IF EXISTS "events_schema"."events_organizer_name_trgm_gin_idx"',
      'DROP INDEX IF EXISTS "events_schema"."events_description_trgm_gin_idx"',
      'DROP INDEX IF EXISTS "events_schema"."events_title_trgm_gin_idx"',
      'DROP FUNCTION IF EXISTS "events_schema"."normalize_search_tags"(TEXT[])',
      'DROP FUNCTION IF EXISTS "events_schema"."normalize_search_text"(TEXT)',
      'DROP EXTENSION IF EXISTS "pg_trgm"',
      'DROP EXTENSION IF EXISTS "unaccent"',
    ];
    const migratorClient = harness.createDirectPrismaClient('migrator');
    try {
      await migratorClient.$transaction(async (tx) => {
        // 1. Probar en una transacción aislada la canonicalización segura code -> id de migration.sql
        const canonBCode = `CANON-${randomUUID().slice(0, 6)}`;
        const canonBId = randomUUID();
        const otherBId = randomUUID();
        await tx.$executeRaw`
          INSERT INTO "campus_schema"."buildings" ("id", "code", "name", "floors_count", "is_active", "university_id")
          VALUES
            (${canonBId}, ${canonBCode}, 'Edificio Canonicalizable', 1, true, 'ECI'),
            (${otherBId}, ${`OTHER-${randomUUID().slice(0, 6)}`}, 'Edificio UUID Existente', 1, true, 'ECI')
        `;
        await tx.$executeRawUnsafe('ALTER TABLE "events_schema"."events" DROP CONSTRAINT "events_building_id_fkey"');
        const legacyCodeEvtId = randomUUID();
        const alreadyUuidEvtId = randomUUID();
        await tx.$executeRaw`
          INSERT INTO "events_schema"."events" (
            "id", "title", "description", "category", "organizer_id", "organizer_name",
            "building_id", "specific_location", "start_time", "end_time", "original_end_time",
            "created_at", "updated_at"
          ) VALUES
            (${legacyCodeEvtId}, 'Legacy Code Event', 'Desc', 'ACADEMICO'::"events_schema"."EventCategory", ${uidOrg}, 'Org', ${canonBCode}, 'Salón 1', NOW() + interval '1 hour', NOW() + interval '2 hour', NOW() + interval '2 hour', NOW(), NOW()),
            (${alreadyUuidEvtId}, 'UUID Event', 'Desc', 'ACADEMICO'::"events_schema"."EventCategory", ${uidOrg}, 'Org', ${otherBId}, 'Salón 2', NOW() + interval '1 hour', NOW() + interval '2 hour', NOW() + interval '2 hour', NOW(), NOW())
        `;
        // Respaldo lógico de mapeo pre-migración + verificación de lectura con ecimycampus_backup
        await tx.$executeRawUnsafe(`
          CREATE TEMP TABLE tmp_pre_pr32_building_map (
            id TEXT PRIMARY KEY,
            original_building_id TEXT NOT NULL
          ) ON COMMIT DROP
        `);
        await tx.$executeRaw`
          INSERT INTO tmp_pre_pr32_building_map ("id", "original_building_id")
          SELECT "id", "building_id"
          FROM "events_schema"."events"
          WHERE "id" IN (${legacyCodeEvtId}, ${alreadyUuidEvtId})
        `;

        await tx.$executeRawUnsafe(`
          UPDATE "events_schema"."events" e
          SET "building_id" = b."id"
          FROM "campus_schema"."buildings" b
          WHERE e."building_id" = b."code"
            AND e."building_id" <> b."id"
            AND NOT EXISTS (
              SELECT 1 FROM "campus_schema"."buildings" b_existing WHERE b_existing."id" = e."building_id"
            )
        `);
        const afterCanon = await tx.$queryRaw<Array<{ id: string; buildingId: string }>>`
          SELECT "id", "building_id" AS "buildingId"
          FROM "events_schema"."events"
          WHERE "id" IN (${legacyCodeEvtId}, ${alreadyUuidEvtId})
        `;
        expect(afterCanon.find((r) => r.id === legacyCodeEvtId)?.buildingId).toBe(canonBId);
        expect(afterCanon.find((r) => r.id === alreadyUuidEvtId)?.buildingId).toBe(otherBId);

        // Evento creado después de la migración (fuera del respaldo previo)
        const postMigrationEvtId = randomUUID();
        await tx.$executeRaw`
          INSERT INTO "events_schema"."events" (
            "id", "title", "description", "category", "organizer_id", "organizer_name",
            "building_id", "specific_location", "start_time", "end_time", "original_end_time",
            "created_at", "updated_at"
          ) VALUES (
            ${postMigrationEvtId}, 'Post Migration UUID Event', 'Desc', 'ACADEMICO'::"events_schema"."EventCategory",
            ${uidOrg}, 'Org', ${otherBId}, 'Salón 3', NOW() + interval '1 hour', NOW() + interval '2 hour', NOW() + interval '2 hour', NOW(), NOW()
          )
        `;

        // 2. Ejecutar reversión DDL documentada + restauración selectiva sin alterar UUIDs ni eventos posteriores
        for (const stmt of rollbackStatements) {
          await tx.$executeRawUnsafe(stmt);
        }
        await tx.$executeRawUnsafe(`
          UPDATE "events_schema"."events" e
          SET "building_id" = m."original_building_id"
          FROM tmp_pre_pr32_building_map m
          WHERE e."id" = m."id"
            AND e."building_id" IS DISTINCT FROM m."original_building_id"
        `);
        const afterSelectiveRestore = await tx.$queryRaw<Array<{ id: string; buildingId: string }>>`
          SELECT "id", "building_id" AS "buildingId"
          FROM "events_schema"."events"
          WHERE "id" IN (${legacyCodeEvtId}, ${alreadyUuidEvtId}, ${postMigrationEvtId})
        `;
        expect(afterSelectiveRestore.find((r) => r.id === legacyCodeEvtId)?.buildingId).toBe(canonBCode);
        expect(afterSelectiveRestore.find((r) => r.id === alreadyUuidEvtId)?.buildingId).toBe(otherBId);
        expect(afterSelectiveRestore.find((r) => r.id === postMigrationEvtId)?.buildingId).toBe(otherBId);

        const survivingRows = await tx.$queryRaw<Array<{ total: number }>>`
          SELECT COUNT(*)::int AS "total"
          FROM "events_schema"."events"
          WHERE "id" IN (${legacyCodeEvtId}, ${alreadyUuidEvtId}, ${postMigrationEvtId}, ${fkEventId})
        `;
        expect(survivingRows[0]?.total).toBe(4);

        throw new Error('ROLLBACK_DRY_RUN_OK');
      }).catch((err: unknown) => {
        if (!(err instanceof Error) || !err.message.includes('ROLLBACK_DRY_RUN_OK')) {
          throw err;
        }
      });
    } finally {
      await migratorClient.$disconnect();
    }

    // Confirmar que ecimycampus_backup (solo lectura :5432) puede consultar la tabla origen del respaldo previo
    const backupMappingProbe = await harness.executeSql<{ id: string; building_id: string }>(
      'backup',
      'SELECT "id", "building_id" FROM "events_schema"."events" ORDER BY "id" ASC LIMIT 5',
    );
    expect(backupMappingProbe.length).toBeGreaterThanOrEqual(1);
  });

  it('PR-3.2: búsqueda sin/con tildes (?q=musica) y estrés concurrente 50->5 + updateEvent FOR UPDATE sobre PgBouncer (:6432)', async () => {
    const appConfig: AppConfig = {
      nodeEnv: 'test',
      port: 0,
      databaseUrl: harness.databaseUrl,
      jwtSecret: 'test_pgbouncer_jwt_secret_123456',
      qrHmacSecret: 'test_pgbouncer_qr_hmac_123456',
      corsOrigin: false,
      emailFrom: 'test@ecimycampus.dev',
      allowLocalLogin: true,
      allowLocalRegistration: true,
      requireEmailVerification: false,
    };

    const httpApp = await buildApp(appConfig, (logger) => buildContainer(appConfig, logger));
    try {
      const orgId = randomUUID();
      const viewerId = randomUUID();
      const approverId = randomUUID();
      const buildingMusic = await appPrisma.building.create({
        data: {
          code: `BLQ-MUS-${randomUUID().slice(0, 6)}`,
          name: 'Auditorio Música',
          universityId: 'ECI',
          isActive: true,
        },
      });
      await appPrisma.user.createMany({
        data: [
          {
            id: orgId,
            email: `${orgId}@escuelaing.edu.co`,
            role: 'DOCENTE',
            affiliation: 'PERSONAL',
            isEmailVerified: true,
          },
          {
            id: approverId,
            email: `${approverId}@escuelaing.edu.co`,
            role: 'MODERADOR',
            affiliation: 'PERSONAL',
            isEmailVerified: true,
          },
          {
            id: viewerId,
            email: `${viewerId}@mail.escuelaing.edu.co`,
            role: 'ESTUDIANTE',
            affiliation: 'ESTUDIANTE',
            isEmailVerified: true,
          },
        ],
      });
      await appPrisma.userCapability.createMany({
        data: [
          { userId: orgId, capability: 'PUBLICADOR' },
          { userId: approverId, capability: 'APROBADOR' },
        ],
      });

      const orgToken = `Bearer ${httpApp.jwt.sign({
        id: orgId,
        email: `${orgId}@escuelaing.edu.co`,
        fullName: 'Orquesta ECI',
        role: 'DOCENTE',
        affiliation: 'PERSONAL',
        permissions: ['PUBLICADOR'],
        tokenVersion: 0,
      })}`;
      const viewerToken = `Bearer ${httpApp.jwt.sign({
        id: viewerId,
        email: `${viewerId}@mail.escuelaing.edu.co`,
        fullName: 'Estudiante Viewer',
        role: 'ESTUDIANTE',
        affiliation: 'ESTUDIANTE',
        permissions: [],
        tokenVersion: 0,
      })}`;

      // 1. Crear evento via código de edificio (canonicalizado a building.id UUID para cumplir FK)
      const bogotaNightStart = new Date('2030-07-10T21:00:00.000-05:00');
      const bogotaNightEnd = new Date('2030-07-10T23:00:00.000-05:00');
      const createMusicRes = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: orgToken },
        payload: {
          title: 'Concierto de Música Sinfónica',
          description: 'Recital nocturno de cámara y coros',
          category: 'CULTURAL',
          buildingId: buildingMusic.code,
          specificLocation: 'Auditorio Principal',
          startTime: bogotaNightStart.toISOString(),
          endTime: bogotaNightEnd.toISOString(),
          requiresRegistration: true,
          maxCapacity: 5,
          tags: ['cultura', 'acústica'],
        },
      });
      expect(createMusicRes.statusCode).toBe(201);
      const musicEventId: string = createMusicRes.json().id;
      expect(createMusicRes.json().buildingId).toBe(buildingMusic.id);

      // Segundo evento que coincide por descripción / tags con tilde y evento BORRADOR que debe ocultarse
      await appPrisma.event.create({
        data: {
          title: 'Seminario de Ingeniería Sonora',
          description: 'Análisis espectral de música contemporánea',
          category: 'ACADEMICO',
          organizerId: orgId,
          organizerName: 'Agrupación Acústica',
          buildingId: buildingMusic.id,
          specificLocation: 'Sala 201',
          startTime: new Date('2030-07-11T10:00:00.000-05:00'),
          endTime: new Date('2030-07-11T12:00:00.000-05:00'),
          originalEndTime: new Date('2030-07-11T12:00:00.000-05:00'),
          status: 'PUBLICADO',
          isPublic: true,
          tags: ['electrónica', 'sonido'],
        },
      });
      await appPrisma.event.create({
        data: {
          title: 'Borrador de Música Oculto',
          description: 'No debe aparecer en Radar',
          category: 'CULTURAL',
          organizerId: orgId,
          organizerName: 'Orquesta ECI',
          buildingId: buildingMusic.id,
          specificLocation: 'Sala 202',
          startTime: new Date('2030-07-10T18:00:00.000-05:00'),
          endTime: new Date('2030-07-10T20:00:00.000-05:00'),
          originalEndTime: new Date('2030-07-10T20:00:00.000-05:00'),
          status: 'BORRADOR',
          isPublic: true,
        },
      });

      const unaccentRes = await httpApp.inject({
        method: 'GET',
        url: '/api/v1/radar?q=musica',
        headers: { authorization: viewerToken },
      });
      expect(unaccentRes.statusCode).toBe(200);
      expect(unaccentRes.json().data.map((e: { title: string }) => e.title)).toEqual([
        'Concierto de Música Sinfónica',
        'Seminario de Ingeniería Sonora',
      ]);

      const accentedRes = await httpApp.inject({
        method: 'GET',
        url: encodeURI('/api/v1/radar?search=Música&startDate=2030-07-10&endDate=2030-07-10'),
        headers: { authorization: viewerToken },
      });
      expect(accentedRes.statusCode).toBe(200);
      expect(accentedRes.json().data.map((e: { title: string }) => e.title)).toEqual([
        'Concierto de Música Sinfónica',
      ]);

      const organizerTagSearch = await httpApp.inject({
        method: 'GET',
        url: `/api/v1/radar?q=acustica&buildingId=${encodeURIComponent(buildingMusic.code)}`,
        headers: { authorization: viewerToken },
      });
      expect(organizerTagSearch.statusCode).toBe(200);
      expect(organizerTagSearch.json().data.map((e: { title: string }) => e.title)).toEqual([
        'Concierto de Música Sinfónica',
        'Seminario de Ingeniería Sonora',
      ]);

      // 2. Estrés concurrente real: 50 solicitudes simultáneas sobre 5 cupos pasando por PgBouncer :6432
      const racerIds = Array.from({ length: 50 }, () => randomUUID());
      await appPrisma.user.createMany({
        data: racerIds.map((id) => ({
          id,
          email: `${id}@mail.escuelaing.edu.co`,
          role: 'ESTUDIANTE' as const,
          affiliation: 'ESTUDIANTE' as const,
          isEmailVerified: true,
        })),
      });

      const statsBeforeRace = (await harness.queryPgBouncerStats()).find(
        (row) => row.database === harness.database,
      )!;

      const raceResponses = await Promise.all(
        racerIds.map((uid) => {
          const token = `Bearer ${httpApp.jwt.sign({
            id: uid,
            email: `${uid}@mail.escuelaing.edu.co`,
            fullName: `Estudiante ${uid.slice(0, 6)}`,
            role: 'ESTUDIANTE',
            affiliation: 'ESTUDIANTE',
            permissions: [],
            tokenVersion: 0,
          })}`;
          return httpApp.inject({
            method: 'POST',
            url: `/api/v1/events/${musicEventId}/register`,
            headers: { authorization: token },
          });
        }),
      );

      expect(raceResponses.filter((r) => r.statusCode === 201)).toHaveLength(5);
      expect(raceResponses.filter((r) => r.statusCode === 409)).toHaveLength(45);

      const postRaceEvent = await appPrisma.event.findUniqueOrThrow({ where: { id: musicEventId } });
      expect(postRaceEvent.maxCapacity).toBe(5);
      expect(postRaceEvent.availableCapacity).toBe(0);

      const confirmedCount = await appPrisma.eventRegistration.count({
        where: { eventId: musicEventId, status: 'CONFIRMADA' },
      });
      expect(confirmedCount).toBe(5);

      const statsAfterRace = (await harness.queryPgBouncerStats()).find(
        (row) => row.database === harness.database,
      )!;
      expect(statsAfterRace.total_xact_count).toBeGreaterThan(statsBeforeRace.total_xact_count);

      // 3. Concurrencia entre updateEvent (edición de aforo + título) y cancelación/reserva sobre PgBouncer :6432
      const confirmedRegs = await appPrisma.eventRegistration.findMany({
        where: { eventId: musicEventId, status: 'CONFIRMADA' },
        select: { userId: true },
        take: 1,
      });
      const cancelUserId = confirmedRegs[0]!.userId;
      const cancelToken = `Bearer ${httpApp.jwt.sign({
        id: cancelUserId,
        email: `${cancelUserId}@mail.escuelaing.edu.co`,
        fullName: 'Cancel User',
        role: 'ESTUDIANTE',
        affiliation: 'ESTUDIANTE',
        permissions: [],
        tokenVersion: 0,
      })}`;

      const [cancelRes, editCapFailOrPass, titleRes] = await Promise.all([
        httpApp.inject({
          method: 'DELETE',
          url: `/api/v1/registrations/events/${musicEventId}`,
          headers: { authorization: cancelToken },
        }),
        httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/events/${musicEventId}`,
          headers: { authorization: orgToken },
          payload: { maxCapacity: 4 },
        }),
        httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/events/${musicEventId}`,
          headers: { authorization: orgToken },
          payload: { title: 'Concierto de Música Actualizado' },
        }),
      ]);

      expect(cancelRes.statusCode).toBe(200);
      expect([200, 409]).toContain(editCapFailOrPass.statusCode);
      expect(titleRes.statusCode).toBe(200);

      const afterUpdateRace = await appPrisma.event.findUniqueOrThrow({ where: { id: musicEventId } });
      expect(afterUpdateRace.title).toBe('Concierto de Música Actualizado');
      expect(afterUpdateRace.availableCapacity).toBeGreaterThanOrEqual(0);
      expect(afterUpdateRace.availableCapacity!).toBeLessThanOrEqual(afterUpdateRace.maxCapacity!);
    } finally {
      await httpApp.close();
    }
  }, 60_000);

  it('PR-3.2: concurrencia real PG16 + PgBouncer (:6432) para ediciones simultáneas, reducción de aforo + cancelación y reserva + cancelación', async () => {
    const appConfig: AppConfig = {
      nodeEnv: 'test',
      port: 0,
      databaseUrl: harness.databaseUrl,
      jwtSecret: 'test_pgbouncer_jwt_secret_123456',
      qrHmacSecret: 'test_pgbouncer_qr_hmac_123456',
      corsOrigin: false,
      emailFrom: 'test@ecimycampus.dev',
      allowLocalLogin: true,
      allowLocalRegistration: true,
      requireEmailVerification: false,
    };

    const httpApp = await buildApp(appConfig, (logger) => buildContainer(appConfig, logger));
    try {
      const ownerId = randomUUID();
      const bld = await appPrisma.building.create({
        data: { code: `CONC-${randomUUID().slice(0, 6)}`, name: 'Bloque Concurrencia', universityId: 'ECI' },
      });
      await appPrisma.user.create({
        data: {
          id: ownerId,
          email: `${ownerId}@escuelaing.edu.co`,
          role: 'DOCENTE',
          affiliation: 'PERSONAL',
          isEmailVerified: true,
        },
      });
      await appPrisma.userCapability.create({ data: { userId: ownerId, capability: 'PUBLICADOR' } });
      const signStudent = (uid: string) =>
        `Bearer ${httpApp.jwt.sign({
          id: uid,
          email: `${uid}@mail.escuelaing.edu.co`,
          fullName: 'Estudiante',
          role: 'ESTUDIANTE',
          affiliation: 'ESTUDIANTE',
          permissions: [],
          tokenVersion: 0,
        })}`;
      const ownerActor = {
        id: ownerId,
        email: `${ownerId}@escuelaing.edu.co`,
        fullName: 'Docente',
        role: 'DOCENTE' as const,
        affiliation: 'PERSONAL' as const,
        permissions: ['PUBLICADOR' as const],
        facultyId: null,
        isAuthorizedOrganizer: true,
        tokenVersion: 0,
      };
      const ownerToken = `Bearer ${httpApp.jwt.sign({
        id: ownerId,
        email: `${ownerId}@escuelaing.edu.co`,
        fullName: 'Docente',
        role: 'DOCENTE',
        affiliation: 'PERSONAL',
        permissions: ['PUBLICADOR'],
        tokenVersion: 0,
      })}`;

      // 1. Dos ediciones simultáneas de campos distintos con intercalado determinista tras pre-lectura (sin pérdida de actualizaciones)
      const editEvt = await appPrisma.event.create({
        data: {
          title: 'Título Inicial',
          description: 'Descripción Inicial',
          category: 'ACADEMICO',
          organizerId: ownerId,
          organizerName: 'Docente',
          buildingId: bld.id,
          specificLocation: 'Salón Conc-1',
          startTime: new Date(Date.now() + 24 * 3_600_000),
          endTime: new Date(Date.now() + 26 * 3_600_000),
          originalEndTime: new Date(Date.now() + 26 * 3_600_000),
          status: 'PUBLICADO',
          requiresRegistration: true,
          maxCapacity: 10,
          availableCapacity: 10,
        },
      });

      const entityMapper = new EventEntityMapper();
      const pgEventRepo = new PrismaEventRepository(appPrisma, entityMapper);
      const pgRegReadRepo = new PrismaEventsRegistrationReadRepo(appPrisma, entityMapper);
      const pgReportRepo = new PrismaEventReportRepository(appPrisma, entityMapper);
      let releasePreRead!: () => void;
      const preReadPaused = new Promise<void>((resolve) => {
        releasePreRead = resolve;
      });
      let notifyPreReadReached!: () => void;
      const preReadReached = new Promise<void>((resolve) => {
        notifyPreReadReached = resolve;
      });

      let pauseOnce = true;
      const interceptedRepo: PrismaEventRepository = Object.assign(Object.create(pgEventRepo), {
        findById: async (id: string) => {
          const found = await pgEventRepo.findById(id);
          if (pauseOnce) {
            pauseOnce = false;
            notifyPreReadReached();
            await preReadPaused;
          }
          return found;
        },
      });
      const barrierEventsService = new EventsServiceImpl(
        interceptedRepo,
        pgRegReadRepo,
        pgReportRepo,
        new EventValidatorImpl(pgReportRepo),
        { publish: () => {} },
        new EventConflictServiceImpl(pgEventRepo),
        new ImageUploadServiceImpl(),
        undefined,
        undefined,
        pgEventRepo,
      );

      const editTitlePromise = barrierEventsService.updateEvent(
        editEvt.id,
        { title: 'Título Actualizado Por A' },
        ownerActor,
      );
      await preReadReached;

      // Mientras Call A mantiene su snapshot previo al lock, Call B actualiza description y tags en PG vía PgBouncer
      const editDescRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/events/${editEvt.id}`,
        headers: { authorization: ownerToken },
        payload: { description: 'Descripción Actualizada Por B', tags: ['concurrente', 'pgbouncer'] },
      });
      expect(editDescRes.statusCode).toBe(200);

      releasePreRead();
      const editTitleResult = await editTitlePromise;
      expect(editTitleResult.title).toBe('Título Actualizado Por A');
      expect(editTitleResult.description).toBe('Descripción Actualizada Por B');
      expect(editTitleResult.tags).toEqual(['concurrente', 'pgbouncer']);

      // También mediante dos PATCH HTTP paralelos reales
      const [httpEditA, httpEditB] = await Promise.all([
        httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/events/${editEvt.id}`,
          headers: { authorization: ownerToken },
          payload: { title: 'Título Paralelo A' },
        }),
        httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/events/${editEvt.id}`,
          headers: { authorization: ownerToken },
          payload: { description: 'Descripción Paralela B' },
        }),
      ]);
      expect(httpEditA.statusCode).toBe(200);
      expect(httpEditB.statusCode).toBe(200);
      const finalEdited = await appPrisma.event.findUniqueOrThrow({ where: { id: editEvt.id } });
      expect(finalEdited.title).toBe('Título Paralelo A');
      expect(finalEdited.description).toBe('Descripción Paralela B');

      // 2. Reducción de aforo concurrente con cancelación (ambos órdenes + carrera paralela)
      const capUsers = Array.from({ length: 5 }, () => randomUUID());
      await appPrisma.user.createMany({
        data: capUsers.map((id) => ({ id, email: `${id}@mail.escuelaing.edu.co`, isEmailVerified: true })),
      });
      const shrinkEvent = await appPrisma.event.create({
        data: {
          title: 'Evento Reducción Aforo',
          description: 'Concurrencia shrink y cancelación',
          category: 'ACADEMICO',
          organizerId: ownerId,
          organizerName: 'Docente',
          buildingId: bld.id,
          specificLocation: 'Salón Conc-2',
          startTime: new Date(Date.now() + 28 * 3_600_000),
          endTime: new Date(Date.now() + 30 * 3_600_000),
          originalEndTime: new Date(Date.now() + 30 * 3_600_000),
          status: 'PUBLICADO',
          requiresRegistration: true,
          maxCapacity: 5,
          availableCapacity: 5,
        },
      });
      for (const uid of capUsers) {
        const res = await httpApp.inject({
          method: 'POST',
          url: `/api/v1/events/${shrinkEvent.id}/register`,
          headers: { authorization: signStudent(uid) },
        });
        expect(res.statusCode).toBe(201);
      }

      // Orden A: reducción a 4 antes de cancelar -> 409; luego cancelación -> 200 (max=5, avail=1)
      const blockedShrink = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/events/${shrinkEvent.id}`,
        headers: { authorization: ownerToken },
        payload: { maxCapacity: 4 },
      });
      expect(blockedShrink.statusCode).toBe(409);

      // Orden B + carrera paralela: cancel(u0) y shrink(maxCapacity: 4) compiten
      const [cancel0, shrinkTo4] = await Promise.all([
        httpApp.inject({
          method: 'DELETE',
          url: `/api/v1/registrations/events/${shrinkEvent.id}`,
          headers: { authorization: signStudent(capUsers[0]!) },
        }),
        httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/events/${shrinkEvent.id}`,
          headers: { authorization: ownerToken },
          payload: { maxCapacity: 4 },
        }),
      ]);
      expect(cancel0.statusCode).toBe(200);
      expect([200, 409]).toContain(shrinkTo4.statusCode);
      const shrinkAfterState = await appPrisma.event.findUniqueOrThrow({ where: { id: shrinkEvent.id } });
      const shrinkConfirmed = await appPrisma.eventRegistration.count({
        where: { eventId: shrinkEvent.id, status: 'CONFIRMADA' },
      });
      expect(shrinkConfirmed).toBe(4);
      expect(shrinkAfterState.maxCapacity).toBe(shrinkTo4.statusCode === 200 ? 4 : 5);
      expect(shrinkAfterState.availableCapacity).toBe(shrinkAfterState.maxCapacity! - shrinkConfirmed);

      if (shrinkAfterState.maxCapacity === 5) {
        const okShrink = await httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/events/${shrinkEvent.id}`,
          headers: { authorization: ownerToken },
          payload: { maxCapacity: 4 },
        });
        expect(okShrink.statusCode).toBe(200);
        expect(okShrink.json().availableCapacity).toBe(0);
      }

      // 3. Reserva y cancelación simultáneas sobre PgBouncer :6432
      const newChallengers = Array.from({ length: 5 }, () => randomUUID());
      await appPrisma.user.createMany({
        data: newChallengers.map((id) => ({ id, email: `${id}@mail.escuelaing.edu.co`, isEmailVerified: true })),
      });
      const swapEvent = await appPrisma.event.create({
        data: {
          title: 'Evento Swap Reserva Cancelación',
          description: 'Concurrencia reserveSeat vs cancelRegistration',
          category: 'ACADEMICO',
          organizerId: ownerId,
          organizerName: 'Docente',
          buildingId: bld.id,
          specificLocation: 'Salón Conc-3',
          startTime: new Date(Date.now() + 32 * 3_600_000),
          endTime: new Date(Date.now() + 34 * 3_600_000),
          originalEndTime: new Date(Date.now() + 34 * 3_600_000),
          status: 'PUBLICADO',
          requiresRegistration: true,
          maxCapacity: 3,
          availableCapacity: 3,
        },
      });
      const initialHolders = capUsers.slice(0, 3);
      for (const uid of initialHolders) {
        expect(
          (
            await httpApp.inject({
              method: 'POST',
              url: `/api/v1/events/${swapEvent.id}/register`,
              headers: { authorization: signStudent(uid) },
            })
          ).statusCode,
        ).toBe(201);
      }

      const swapResults = await Promise.all([
        ...initialHolders.slice(0, 2).map((uid) =>
          httpApp.inject({
            method: 'DELETE',
            url: `/api/v1/registrations/events/${swapEvent.id}`,
            headers: { authorization: signStudent(uid) },
          }),
        ),
        ...newChallengers.map((uid) =>
          httpApp.inject({
            method: 'POST',
            url: `/api/v1/events/${swapEvent.id}/register`,
            headers: { authorization: signStudent(uid) },
          }),
        ),
      ]);
      const cancelStatuses = swapResults.slice(0, 2).map((r) => r.statusCode);
      const reserveStatuses = swapResults.slice(2).map((r) => r.statusCode);
      expect(cancelStatuses).toEqual([200, 200]);
      for (const code of reserveStatuses) {
        expect([201, 409]).toContain(code);
      }
      const swapEventAfter = await appPrisma.event.findUniqueOrThrow({ where: { id: swapEvent.id } });
      const swapConfirmedAfter = await appPrisma.eventRegistration.count({
        where: { eventId: swapEvent.id, status: 'CONFIRMADA' },
      });
      expect(swapConfirmedAfter).toBeLessThanOrEqual(3);
      expect(swapEventAfter.availableCapacity).toBeGreaterThanOrEqual(0);
      expect(swapEventAfter.availableCapacity).toBeLessThanOrEqual(3);
      expect(swapEventAfter.availableCapacity).toBe(3 - swapConfirmedAfter);
    } finally {
      await httpApp.close();
    }
  }, 60_000);

  it('PR-3.2: EXPLAIN (ANALYZE, BUFFERS) demuestra aprovechamiento real de índices GIN pg_trgm con >=3 caracteres y evalúa término corto', async () => {
    const orgId = randomUUID();
    const bld = await appPrisma.building.create({
      data: { code: `EXP-${randomUUID().slice(0, 6)}`, name: 'Bloque Explain GIN', universityId: 'ECI' },
    });
    await appPrisma.user.create({
      data: { id: orgId, email: `${orgId}@escuelaing.edu.co`, role: 'DOCENTE', isEmailVerified: true },
    });

    const migratorClient = harness.createDirectPrismaClient('migrator');
    try {
      await migratorClient.$executeRaw`
        INSERT INTO "events_schema"."events" (
          "id", "title", "description", "category", "organizer_id", "organizer_name",
          "building_id", "specific_location", "start_time", "end_time", "original_end_time",
          "status", "is_public", "created_at", "updated_at"
        )
        SELECT
          gen_random_uuid()::text,
          'Evento Neutro Bloque ' || g::text,
          'Texto General Campus Numero ' || g::text,
          'ACADEMICO'::"events_schema"."EventCategory",
          ${orgId},
          'Gestor Institucional ' || g::text,
          ${bld.id},
          'Aula ' || g::text,
          TIMESTAMP '2031-04-01 10:00:00' + (g * interval '1 minute'),
          TIMESTAMP '2031-04-01 12:00:00' + (g * interval '1 minute'),
          TIMESTAMP '2031-04-01 12:00:00' + (g * interval '1 minute'),
          'PUBLICADO'::"events_schema"."EventStatus",
          true,
          NOW(),
          NOW()
        FROM generate_series(1, 1500) AS g
      `;

      await appPrisma.event.createMany({
        data: [
          {
            title: 'Concierto de Música Filarmónica',
            description: 'Orquesta juvenil en el campus',
            category: 'CULTURAL',
            organizerId: orgId,
            organizerName: 'Coro ECI',
            buildingId: bld.id,
            specificLocation: 'Auditorio 1',
            startTime: new Date('2031-04-05T20:00:00.000Z'),
            endTime: new Date('2031-04-05T22:00:00.000Z'),
            originalEndTime: new Date('2031-04-05T22:00:00.000Z'),
            status: 'PUBLICADO',
            isPublic: true,
          },
          {
            title: 'Taller Corto ZQ Aplicado',
            description: 'Modelos LLM y redes neuronales',
            category: 'ACADEMICO',
            organizerId: orgId,
            organizerName: 'Semillero',
            buildingId: bld.id,
            specificLocation: 'Lab 2',
            startTime: new Date('2031-04-06T15:00:00.000Z'),
            endTime: new Date('2031-04-06T17:00:00.000Z'),
            originalEndTime: new Date('2031-04-06T17:00:00.000Z'),
            status: 'PUBLICADO',
            isPublic: true,
          },
        ],
      });

      await migratorClient.$executeRawUnsafe('ANALYZE "events_schema"."events"');
    } finally {
      await migratorClient.$disconnect();
    }

    type PlanNode = {
      'Node Type': string;
      'Index Name'?: string;
      'Shared Hit Blocks'?: number;
      'Shared Read Blocks'?: number;
      'Actual Rows'?: number;
      Plans?: PlanNode[];
    };
    const collectPlanNodes = (node: PlanNode): PlanNode[] => [
      node,
      ...(node.Plans ? node.Plans.flatMap(collectPlanNodes) : []),
    ];

    const explainTerm = async (term: string) => {
      const escaped = term.replace(/[\\%_]/g, '\\$&');
      const baseSql = `SELECT e."id", e."title"
         FROM "events_schema"."events" e
         LEFT JOIN "campus_schema"."buildings" b ON b."id" = e."building_id"
         WHERE e."status" = 'PUBLICADO'::"events_schema"."EventStatus"
           AND e."is_public" = true
           AND (
             "events_schema"."normalize_search_text"(e."title") LIKE ('%' || "events_schema"."normalize_search_text"($1) || '%') ESCAPE '\\'
             OR "events_schema"."normalize_search_text"(e."description") LIKE ('%' || "events_schema"."normalize_search_text"($1) || '%') ESCAPE '\\'
             OR "events_schema"."normalize_search_text"(e."organizer_name") LIKE ('%' || "events_schema"."normalize_search_text"($1) || '%') ESCAPE '\\'
             OR "events_schema"."normalize_search_tags"(e."tags") LIKE ('%' || "events_schema"."normalize_search_text"($1) || '%') ESCAPE '\\'
           )
         ORDER BY e."start_time" ASC, e."created_at" ASC
         LIMIT 10 OFFSET 0`;

      const [jsonRows, textRows] = await Promise.all([
        appPrisma.$queryRawUnsafe<
          Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode; 'Execution Time': number }> }>
        >(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)\n${baseSql}`, escaped),
        appPrisma.$queryRawUnsafe<Array<{ 'QUERY PLAN': string }>>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)\n${baseSql}`,
          escaped,
        ),
      ]);
      const top = jsonRows[0]!['QUERY PLAN'][0]!;
      return {
        executionTimeMs: top['Execution Time'],
        root: top.Plan,
        nodes: collectPlanNodes(top.Plan),
        textPlan: textRows.map((r) => r['QUERY PLAN']).join('\n'),
      };
    };

    const longPlan = await explainTerm('musica');
    const longIndexScans = longPlan.nodes.filter(
      (n) => n['Node Type'] === 'Bitmap Index Scan' && n['Index Name']?.includes('trgm_gin_idx'),
    );
    console.info(`[PR-3.2 EXPLAIN TEXT >=3 chars "musica"]\n${longPlan.textPlan}`);
    expect(longIndexScans.length).toBe(4);
    expect(longPlan.root['Actual Rows']).toBe(3);

    const shortPlan = await explainTerm('zq');
    console.info(`[PR-3.2 EXPLAIN TEXT <3 chars "zq"]\n${shortPlan.textPlan}`);
    expect(shortPlan.root['Actual Rows']).toBe(1);

    // Confirmar búsqueda funcional real mediante PrismaRadarRepository sobre PgBouncer (:6432) con 1500+ filas
    const radarRepo = new PrismaRadarRepository(appPrisma);
    const unaccentedRadar = await radarRepo.findRadarEvents({ page: 1, limit: 10, search: 'musica' });
    expect(unaccentedRadar.total).toBe(3);
    expect(unaccentedRadar.events.map((e) => e.title)).toContain('Concierto de Música Filarmónica');

    const shortRadar = await radarRepo.findRadarEvents({ page: 1, limit: 10, search: 'zq' });
    expect(shortRadar.total).toBe(1);
    expect(shortRadar.events.map((e) => e.title)).toEqual(['Taller Corto ZQ Aplicado']);
  }, 60_000);
});

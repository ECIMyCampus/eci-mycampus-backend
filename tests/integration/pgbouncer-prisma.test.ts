import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import { getCriticalConfigIssues, loadConfig, type AppConfig } from '../../src/config/env';
import { buildContainer } from '../../src/container';
import { EventEntityMapper } from '../../src/modules/events/mappers/event-entity.mapper';
import {
  EventPeriodicJobsService,
  PrismaEventMaintenanceRepository,
} from '../../src/modules/events';
import {
  AuditRetentionService,
  PrismaAuditRetentionRepository,
} from '../../src/modules/admin';
import {
  AuthTokenCleanupService,
  PrismaAuthTokenCleanupRepository,
} from '../../src/modules/auth';
import { PrismaEventReportRepository } from '../../src/modules/events/repositories/prisma/prisma-event-report.repository';
import { PrismaEventRepository } from '../../src/modules/events/repositories/prisma/prisma-event.repository';
import { PrismaRegistrationRepository as PrismaEventsRegistrationReadRepo } from '../../src/modules/events/repositories/prisma/prisma-registration.repository';
import { EventConflictServiceImpl } from '../../src/modules/events/services/impl/event-conflict.service.impl';
import { EventsServiceImpl } from '../../src/modules/events/services/impl/events.service.impl';
import { ImageUploadServiceImpl } from '../../src/modules/events/services/impl/image-upload.service.impl';
import { EventValidatorImpl } from '../../src/modules/events/validators/impl/event.validator.impl';
import {
  InProcessWorkerScheduler,
  OutboxProcessorService,
  OutboxRetryPolicy,
  PeriodicJobRunnerService,
  PrismaBackgroundJobLockRepository,
  PrismaNotificationRepository,
  PrismaTransactionalOutboxWriter,
  ResendOutboxEmailSender,
  type OutboxSendContext,
  type PeriodicJobDefinition,
} from '../../src/modules/notifications';
import { createModerationModule } from '../../src/modules/moderation';
import { createQaModule } from '../../src/modules/qa';
import {
  createAdminCampusModule,
  createCampusModule,
  createNavigationModule,
  NavigationServiceImpl,
  PrismaNavigationRepository,
} from '../../src/modules/campus';
import { PrismaRadarRepository } from '../../src/modules/radar/repositories/prisma/prisma-radar.repository';
import { radarHttpModule } from '../../src/modules/radar/module';
import { RadarServiceImpl } from '../../src/modules/radar/services/impl/radar.service.impl';
import { createAdminPermissionsModule, createUsersModule } from '../../src/modules/users';
import { UsersServiceImpl } from '../../src/modules/users/services/impl/users.service.impl';
import { PrismaUserProfileRepository } from '../../src/modules/users/repositories/prisma/prisma-user-profile.repository';
import { Argon2PasswordHasher, createActorSessionVerifier } from '../../src/modules/auth';
import {
  NAVIGATION_BIDIRECTIONAL_EDGES,
  PENDING_UNDERGRADUATE_PROGRAMS_BE_08,
  reconcileNavigationGraph,
  seedDatabase,
} from '../../prisma/seed';
import { AzureBlobStorageAdapter } from '../../src/shared/persistence/storage/azure-blob-storage.adapter';
import { OutboxPartialIdempotencyException } from '../../src/shared/application/outbox';
import { TransactionContext } from '../../src/shared/application/unit-of-work';
import { checkDatabaseReadiness } from '../../src/shared/database/prisma';
import { PrismaUnitOfWork } from '../../src/shared/database/prisma-unit-of-work';
import { InvalidTransactionContextError, unwrapTransactionClient } from '../../src/shared/persistence/prisma-transaction';
import {
  isContainerHarnessRequired,
  isDockerAvailable,
  startPgBouncerTestHarness,
  type PgBouncerHarness,
} from '../helpers/pgbouncer-harness';
import { startMailpitHarness, type MailpitHarness } from '../helpers/mailpit-harness';
import { startAzuriteHarness } from '../helpers/azurite-harness';
import { buildMultipartImagePayload, createRealImageBuffer } from '../helpers/image-fixtures';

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

  it('PR-3.3: aplica migración 20261212000000_outbox_schema_atomic_uow sobre esquema histórico con NULL keys y max_retries heredados', async () => {
    const legacyDbName = `legacy_pr33_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const migrationsDir = join(process.cwd(), 'prisma', 'schema', 'migrations');
    const allMigrationDirs = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const pr33Migration = '20261212000000_outbox_schema_atomic_uow';
    const prePr33Migrations = allMigrationDirs.filter((name) => name < pr33Migration);
    expect(allMigrationDirs).toContain(pr33Migration);
    expect(prePr33Migrations.length).toBeGreaterThanOrEqual(10);

    const adminRootUrl = new URL(harness.adminDatabaseUrl);
    const adminBaseClient = new Client({ connectionString: adminRootUrl.toString() });
    await adminBaseClient.connect();
    try {
      await adminBaseClient.query(`CREATE DATABASE "${legacyDbName}" OWNER "${harness.roles.migrator}"`);
    } finally {
      await adminBaseClient.end();
    }

    const legacyAdminUrl = new URL(harness.adminDatabaseUrl);
    legacyAdminUrl.pathname = `/${legacyDbName}`;
    const legacyMigratorUrl = new URL(harness.directUrl);
    legacyMigratorUrl.pathname = `/${legacyDbName}`;

    const legacyAdminClient = new Client({ connectionString: legacyAdminUrl.toString() });
    const legacyMigratorClient = new Client({ connectionString: legacyMigratorUrl.toString() });
    await legacyAdminClient.connect();
    await legacyMigratorClient.connect();

    try {
      for (const dir of prePr33Migrations) {
        const sql = readFileSync(join(migrationsDir, dir, 'migration.sql'), 'utf8');
        await legacyAdminClient.query(sql);
      }

      // Grant ownership of schemas/tables to ecimycampus_migrator just like DIRECT_URL deployments
      await legacyAdminClient.query(`
        DO $$
        DECLARE s text; r record;
        BEGIN
          FOR s IN SELECT unnest(ARRAY['auth_schema', 'campus_schema', 'events_schema']) LOOP
            EXECUTE format('ALTER SCHEMA %I OWNER TO %I', s, '${harness.roles.migrator}');
            FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = s LOOP
              EXECUTE format('ALTER TABLE %I.%I OWNER TO %I', s, r.tablename, '${harness.roles.migrator}');
            END LOOP;
          END LOOP;
        END $$;
      `);

      // Seed historical pre-PR-3.3 rows across users, buildings, events, registrations, in_app_notifications & notification_outbox
      const userId = randomUUID();
      const buildingId = randomUUID();
      const eventId = randomUUID();
      const regId = randomUUID();
      const outboxPend1 = randomUUID();
      const outboxPend3 = randomUUID();
      const outboxInProc3 = randomUUID();
      const outboxSent = randomUUID();
      const outboxFailed = randomUUID();

      await legacyAdminClient.query(
        `INSERT INTO "auth_schema"."users" ("id", "email", "role", "affiliation", "is_email_verified", "updated_at")
         VALUES ($1, $2, 'DOCENTE', 'PERSONAL', true, NOW())`,
        [userId, `${userId}@escuelaing.edu.co`],
      );
      await legacyAdminClient.query(
        `INSERT INTO "auth_schema"."user_profiles" ("user_id", "full_name", "habeas_data_accepted_at")
         VALUES ($1, 'Histórico PR33', NOW())`,
        [userId],
      );
      await legacyAdminClient.query(
        `INSERT INTO "campus_schema"."universities" ("id", "name")
         VALUES ('ECI', 'Escuela Colombiana de Ingeniería Julio Garavito')
         ON CONFLICT ("id") DO NOTHING`,
      );
      await legacyAdminClient.query(
        `INSERT INTO "campus_schema"."buildings" ("id", "code", "name", "university_id")
         VALUES ($1, $2, 'Edificio Histórico', 'ECI')`,
        [buildingId, `BLQ-H-${userId.slice(0, 6)}`],
      );
      await legacyAdminClient.query(
        `INSERT INTO "events_schema"."events"
         ("id", "title", "description", "category", "organizer_id", "organizer_name", "building_id", "specific_location", "start_time", "end_time", "original_end_time", "status", "updated_at")
         VALUES ($1, 'Evento Pre-PR33', 'Desc histórica', 'ACADEMICO', $2, 'Org Hist', $3, 'Aula H-1', NOW() + INTERVAL '2 days', NOW() + INTERVAL '4 hours' + INTERVAL '2 days', NOW() + INTERVAL '4 hours' + INTERVAL '2 days', 'PUBLICADO', NOW())`,
        [eventId, userId, buildingId],
      );
      await legacyAdminClient.query(
        `INSERT INTO "events_schema"."event_registrations" ("id", "event_id", "user_id", "status")
         VALUES ($1, $2, $3, 'CONFIRMADA')`,
        [regId, eventId, userId],
      );
      await legacyAdminClient.query(
        `INSERT INTO "events_schema"."in_app_notifications" ("id", "user_id", "title", "message")
         VALUES ($1, $2, 'Aviso Legacy 1', 'Contenido 1'), ($3, $2, 'Aviso Legacy 2', 'Contenido 2')`,
        [randomUUID(), userId, randomUUID()],
      );
      await legacyAdminClient.query(
        `INSERT INTO "events_schema"."notification_outbox"
         ("id", "recipient_id", "destination", "subject", "content", "status", "retry_count", "max_retries", "locked_until", "claim_token")
         VALUES
         ($1, $6, 'h@escuelaing.edu.co', 'Pend 1', 'Body', 'PENDIENTE', 1, 3, NULL, NULL),
         ($2, $6, 'h@escuelaing.edu.co', 'Pend 3', 'Body', 'PENDIENTE', 3, 3, NULL, NULL),
         ($3, $6, 'h@escuelaing.edu.co', 'EnProc 3', 'Body', 'EN_PROCESO', 3, 3, NOW() + INTERVAL '30 seconds', 'claim-hist-1'),
         ($4, $6, 'h@escuelaing.edu.co', 'Enviado 0', 'Body', 'ENVIADO', 0, 3, NULL, NULL),
         ($5, $6, 'h@escuelaing.edu.co', 'Fallido 3', 'Body', 'FALLIDO', 3, 3, NULL, NULL)`,
        [outboxPend1, outboxPend3, outboxInProc3, outboxSent, outboxFailed, userId],
      );

      // Apply PR-3.3 migration via ecimycampus_migrator over direct connection
      const pr33Sql = readFileSync(join(migrationsDir, pr33Migration, 'migration.sql'), 'utf8');
      await legacyMigratorClient.query(pr33Sql);

      const eventCols = await legacyMigratorClient.query<{
        state_version: number;
        pending_reschedule_notice: boolean;
      }>(
        `SELECT "state_version", "pending_reschedule_notice" FROM "events_schema"."events" WHERE "id" = $1`,
        [eventId],
      );
      expect(eventCols.rows[0]).toEqual({ state_version: 0, pending_reschedule_notice: false });

      const regCols = await legacyMigratorClient.query<{ cycle_count: number }>(
        `SELECT "cycle_count" FROM "events_schema"."event_registrations" WHERE "id" = $1`,
        [regId],
      );
      expect(regCols.rows[0]?.cycle_count).toBe(1);

      const inAppRows = await legacyMigratorClient.query<{ idempotency_key: string | null }>(
        `SELECT "idempotency_key" FROM "events_schema"."in_app_notifications" WHERE "user_id" = $1`,
        [userId],
      );
      expect(inAppRows.rows).toHaveLength(2);
      expect(inAppRows.rows.every((r) => r.idempotency_key === null)).toBe(true);

      const outboxRows = await legacyMigratorClient.query<{
        id: string;
        status: string;
        retry_count: number;
        max_retries: number;
        event_type: string;
        idempotency_key: string | null;
      }>(
        `SELECT "id", "status", "retry_count", "max_retries", "event_type", "idempotency_key"
         FROM "events_schema"."notification_outbox"
         WHERE "recipient_id" = $1`,
        [userId],
      );
      const byId = new Map(outboxRows.rows.map((r) => [r.id, r]));
      expect(byId.get(outboxPend1)).toMatchObject({
        status: 'PENDIENTE',
        max_retries: 5,
        event_type: 'GENERIC_NOTIFICATION',
        idempotency_key: null,
      });
      expect(byId.get(outboxPend3)).toMatchObject({ status: 'PENDIENTE', retry_count: 3, max_retries: 5 });
      expect(byId.get(outboxInProc3)).toMatchObject({ status: 'EN_PROCESO', retry_count: 3, max_retries: 5 });
      expect(byId.get(outboxSent)).toMatchObject({ status: 'ENVIADO', retry_count: 0, max_retries: 3 });
      expect(byId.get(outboxFailed)).toMatchObject({ status: 'FALLIDO', retry_count: 3, max_retries: 3 });

      // Ensure PrismaNotificationRepository reclaims the upgraded PENDIENTE retry_count=3 record cleanly
      const legacyAppPrisma = await (async () => {
        const { PrismaClient: LegacyClient } = await import('@prisma/client');
        return new LegacyClient({ datasourceUrl: legacyAdminUrl.toString() });
      })();
      try {
        const notifRepo = new PrismaNotificationRepository(legacyAppPrisma);
        const claimed = await notifRepo.findPendingOutboxMessages(10);
        expect(claimed.map((m) => m.id)).toContain(outboxPend3);
        expect(claimed.map((m) => m.id)).toContain(outboxPend1);
        expect(claimed.map((m) => m.id)).not.toContain(outboxSent);
        expect(claimed.map((m) => m.id)).not.toContain(outboxFailed);
      } finally {
        await legacyAppPrisma.$disconnect();
      }
    } finally {
      await legacyMigratorClient.end().catch(() => undefined);
      await legacyAdminClient.end().catch(() => undefined);
      const dropClient = new Client({ connectionString: adminRootUrl.toString() });
      await dropClient.connect();
      try {
        await dropClient.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [legacyDbName],
        );
        await dropClient.query(`DROP DATABASE IF EXISTS "${legacyDbName}"`);
      } finally {
        await dropClient.end();
      }
    }
  }, 60_000);

  it('PR-3.3: comparte txid_current() entre negocio/auditoría/in_app/outbox sobre PgBouncer y aplica idempotencia concurrente entre tablas', async () => {
    class ForgedSubTx extends TransactionContext {}

    const unitOfWork = new PrismaUnitOfWork(appPrisma);
    const outboxWriter = new PrismaTransactionalOutboxWriter(appPrisma);

    const userId = randomUUID();
    await appPrisma.user.create({
      data: {
        id: userId,
        email: `${userId}@escuelaing.edu.co`,
        role: 'DOCENTE',
        affiliation: 'PERSONAL',
        isEmailVerified: true,
        profile: {
          create: {
            fullName: 'PR33 Outbox Racer',
            habeasDataAcceptedAt: new Date(),
          },
        },
      },
    });

    // 1. Subclass / forged TransactionContext & closed token rejected at runtime by WeakMap
    await expect(
      outboxWriter.enqueue(new ForgedSubTx(), {
        recipientId: userId,
        eventType: 'GENERIC_NOTIFICATION',
        idempotencyKey: `mc:v1:forged:${userId}`,
        title: 'Forged',
        message: 'Must fail',
      }),
    ).rejects.toThrow(InvalidTransactionContextError);

    let leakedTx: TransactionContext | undefined;
    const sameTxKey = `mc:v1:same-tx:${userId}`;
    const txAuditId = randomUUID();
    const txProof = await unitOfWork.execute(async (tx) => {
      leakedTx = tx;
      const prismaTx = unwrapTransactionClient<PrismaClient>(tx);
      const [{ xid }] = await prismaTx.$queryRaw<Array<{ xid: string }>>`SELECT txid_current()::text AS xid`;
      await prismaTx.auditLog.create({
        data: {
          id: txAuditId,
          actorId: userId,
          action: 'PR33_SAME_TX_PROOF',
          targetEntity: 'User',
          targetId: userId,
          payload: {},
          ipAddress: '127.0.0.1',
        },
      });
      await outboxWriter.enqueue(tx, {
        recipientId: userId,
        eventType: 'GENERIC_NOTIFICATION',
        idempotencyKey: sameTxKey,
        title: 'Same TX Notice',
        message: 'Escrito en una sola transacción',
        channel: 'EMAIL',
        email: `${userId}@escuelaing.edu.co`,
      });
      const [{ auditXmin }] = await prismaTx.$queryRaw<Array<{ auditXmin: string }>>`
        SELECT xmin::text AS "auditXmin" FROM "auth_schema"."audit_logs" WHERE "id" = ${txAuditId}
      `;
      const [{ inAppXmin }] = await prismaTx.$queryRaw<Array<{ inAppXmin: string }>>`
        SELECT xmin::text AS "inAppXmin" FROM "events_schema"."in_app_notifications" WHERE "idempotency_key" = ${sameTxKey}
      `;
      const [{ outboxXmin }] = await prismaTx.$queryRaw<Array<{ outboxXmin: string }>>`
        SELECT xmin::text AS "outboxXmin" FROM "events_schema"."notification_outbox" WHERE "idempotency_key" = ${sameTxKey}
      `;
      return { xid, auditXmin, inAppXmin, outboxXmin };
    });
    const xid32 = (BigInt(txProof.xid) & 0xffffffffn).toString();
    expect(txProof.auditXmin).toBe(xid32);
    expect(txProof.inAppXmin).toBe(xid32);
    expect(txProof.outboxXmin).toBe(xid32);
    await expect(
      outboxWriter.enqueue(leakedTx!, {
        recipientId: userId,
        eventType: 'GENERIC_NOTIFICATION',
        idempotencyKey: `mc:v1:closed:${userId}`,
        title: 'Closed',
        message: 'Closed token',
      }),
    ).rejects.toThrow(InvalidTransactionContextError);

    const raceBuildingId = randomUUID();
    await appPrisma.building.create({
      data: {
        id: raceBuildingId,
        code: `BLQ-RC-${raceBuildingId.slice(0, 6)}`,
        name: 'Edificio Carrera Outbox',
        universityId: 'ECI',
      },
    });
    const futureRaceStart = new Date(Date.now() + 9 * 86_400_000);
    const futureRaceEnd = new Date(futureRaceStart.getTime() + 7_200_000);

    // 2A. Concurrencia determinista: T1 vs T2 compiten por la misma idempotency_key con mutación real de Event + AuditLog
    const raceCommitKey = `mc:v1:race-commit:${randomUUID()}`;
    let signalT1Inserted!: () => void;
    const t1Inserted = new Promise<void>((r) => {
      signalT1Inserted = r;
    });
    let releaseT1Commit!: () => void;
    const waitT1Commit = new Promise<void>((r) => {
      releaseT1Commit = r;
    });

    const t1EventId = randomUUID();
    const t2EventId = randomUUID();
    const t1AuditId = randomUUID();
    const t2AuditId = randomUUID();

    const pT1 = unitOfWork.execute(async (tx) => {
      const prismaTx = unwrapTransactionClient<PrismaClient>(tx);
      await prismaTx.event.create({
        data: {
          id: t1EventId,
          title: 'Evento T1 Ganador',
          description: 'Mutación real de negocio T1',
          category: 'ACADEMICO',
          organizerId: userId,
          organizerName: 'PR33 Outbox Racer',
          buildingId: raceBuildingId,
          specificLocation: 'Salón Race-1',
          startTime: futureRaceStart,
          endTime: futureRaceEnd,
          originalEndTime: futureRaceEnd,
          status: 'BORRADOR',
          stateVersion: 1,
        },
      });
      await prismaTx.auditLog.create({
        data: {
          id: t1AuditId,
          actorId: userId,
          action: 'PR33_RACE_T1',
          targetEntity: 'Event',
          targetId: t1EventId,
          payload: {},
          ipAddress: '127.0.0.1',
        },
      });
      await outboxWriter.enqueue(tx, {
        recipientId: userId,
        eventType: 'GENERIC_NOTIFICATION',
        idempotencyKey: raceCommitKey,
        title: 'Race Winner',
        message: 'T1 wins',
        channel: 'EMAIL',
        email: `${userId}@escuelaing.edu.co`,
      });
      signalT1Inserted();
      await waitT1Commit;
    });

    await t1Inserted;
    const pT2 = unitOfWork
      .execute(async (tx) => {
        const prismaTx = unwrapTransactionClient<PrismaClient>(tx);
        await prismaTx.event.create({
          data: {
            id: t2EventId,
            title: 'Evento T2 Perdedor',
            description: 'Mutación real de negocio T2',
            category: 'ACADEMICO',
            organizerId: userId,
            organizerName: 'PR33 Outbox Racer',
            buildingId: raceBuildingId,
            specificLocation: 'Salón Race-2',
            startTime: futureRaceStart,
            endTime: futureRaceEnd,
            originalEndTime: futureRaceEnd,
            status: 'BORRADOR',
            stateVersion: 1,
          },
        });
        await prismaTx.auditLog.create({
          data: {
            id: t2AuditId,
            actorId: userId,
            action: 'PR33_RACE_T2',
            targetEntity: 'Event',
            targetId: t2EventId,
            payload: {},
            ipAddress: '127.0.0.1',
          },
        });
        await outboxWriter.enqueue(tx, {
          recipientId: userId,
          eventType: 'GENERIC_NOTIFICATION',
          idempotencyKey: raceCommitKey,
          title: 'Race Loser',
          message: 'T2 loses',
          channel: 'EMAIL',
          email: `${userId}@escuelaing.edu.co`,
        });
      })
      .then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      );

    await new Promise((r) => setTimeout(r, 80));
    releaseT1Commit();
    await pT1;
    const t2Res = await pT2;
    expect(t2Res.ok).toBe(false);
    expect(await appPrisma.event.findUnique({ where: { id: t1EventId } })).not.toBeNull();
    expect(await appPrisma.event.findUnique({ where: { id: t2EventId } })).toBeNull();
    expect(await appPrisma.auditLog.findUnique({ where: { id: t1AuditId } })).not.toBeNull();
    expect(await appPrisma.auditLog.findUnique({ where: { id: t2AuditId } })).toBeNull();
    expect(await appPrisma.inAppNotification.count({ where: { idempotencyKey: raceCommitKey } })).toBe(1);
    expect(await appPrisma.notificationOutbox.count({ where: { idempotencyKey: raceCommitKey } })).toBe(1);

    // 2B. Concurrencia determinista estricta: T1 aborta DESPUÉS de insertar in_app_notifications y ANTES de insertar notification_outbox
    const raceRollbackKey = `mc:v1:race-rb:${randomUUID()}`;
    let signalRbInAppInserted!: () => void;
    const rbInAppInserted = new Promise<void>((r) => {
      signalRbInAppInserted = r;
    });
    let releaseRbBeforeOutbox!: () => void;
    const waitRbBeforeOutbox = new Promise<void>((r) => {
      releaseRbBeforeOutbox = r;
    });
    const t1RbEventId = randomUUID();
    const t1RbAuditId = randomUUID();
    const t2WinnerEventId = randomUUID();
    const t2WinnerAuditId = randomUUID();
    let t1OutboxCreateManyCalls = 0;

    const interceptedPrismaForT1 = new Proxy(appPrisma, {
      get(target, prop, receiver) {
        if (prop === '$transaction') {
          return (fn: (rawTx: unknown) => Promise<unknown>, opts?: unknown) =>
            (target.$transaction as (cb: (rawTx: unknown) => Promise<unknown>, options?: unknown) => Promise<unknown>)(
              async (rawTx) => {
                const txObj = rawTx as Record<string, unknown>;
                const proxiedTx = new Proxy(txObj, {
                  get(txTarget, txProp, txReceiver) {
                    if (txProp === 'inAppNotification') {
                      const origDelegate = Reflect.get(txTarget, txProp, txReceiver) as Record<string, unknown>;
                      return new Proxy(origDelegate, {
                        get(dTarget, dProp, dReceiver) {
                          if (dProp === 'createMany') {
                            return async (args: unknown) => {
                              await (dTarget.createMany as (a: unknown) => Promise<unknown>)(args);
                              signalRbInAppInserted();
                              await waitRbBeforeOutbox;
                              throw new Error('INTENTIONAL_T1_ABORT_BEFORE_OUTBOX');
                            };
                          }
                          return Reflect.get(dTarget, dProp, dReceiver);
                        },
                      });
                    }
                    if (txProp === 'notificationOutbox') {
                      const origDelegate = Reflect.get(txTarget, txProp, txReceiver) as Record<string, unknown>;
                      return new Proxy(origDelegate, {
                        get(dTarget, dProp, dReceiver) {
                          if (dProp === 'createMany') {
                            t1OutboxCreateManyCalls += 1;
                          }
                          return Reflect.get(dTarget, dProp, dReceiver);
                        },
                      });
                    }
                    return Reflect.get(txTarget, txProp, txReceiver);
                  },
                });
                return fn(proxiedTx);
              },
              opts,
            );
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const unitOfWorkT1Intercept = new PrismaUnitOfWork(interceptedPrismaForT1);

    const pAbortT1 = unitOfWorkT1Intercept
      .execute(async (tx) => {
        const prismaTx = unwrapTransactionClient<PrismaClient>(tx);
        await prismaTx.event.create({
          data: {
            id: t1RbEventId,
            title: 'Evento T1 Abortado Entre Tablas',
            description: 'Debe revertirse por completo',
            category: 'ACADEMICO',
            organizerId: userId,
            organizerName: 'PR33 Outbox Racer',
            buildingId: raceBuildingId,
            specificLocation: 'Salón RB-Between-1',
            startTime: futureRaceStart,
            endTime: futureRaceEnd,
            originalEndTime: futureRaceEnd,
            status: 'BORRADOR',
            stateVersion: 1,
          },
        });
        await prismaTx.auditLog.create({
          data: {
            id: t1RbAuditId,
            actorId: userId,
            action: 'PR33_T1_ABORT_BETWEEN_TABLES',
            targetEntity: 'Event',
            targetId: t1RbEventId,
            payload: {},
            ipAddress: '127.0.0.1',
          },
        });
        await outboxWriter.enqueue(tx, {
          recipientId: userId,
          eventType: 'GENERIC_NOTIFICATION',
          idempotencyKey: raceRollbackKey,
          title: 'Aborted T1',
          message: 'Will abort before notification_outbox',
          channel: 'EMAIL',
          email: `${userId}@escuelaing.edu.co`,
        });
      })
      .catch((e: unknown) => e);

    await rbInAppInserted;
    const pWinnerT2 = unitOfWork.execute(async (tx) => {
      const prismaTx = unwrapTransactionClient<PrismaClient>(tx);
      await prismaTx.event.create({
        data: {
          id: t2WinnerEventId,
          title: 'Evento T2 Tras Rollback Intermedio',
          description: 'Mutación T2 debe persistir',
          category: 'ACADEMICO',
          organizerId: userId,
          organizerName: 'PR33 Outbox Racer',
          buildingId: raceBuildingId,
          specificLocation: 'Salón RB-Between-2',
          startTime: futureRaceStart,
          endTime: futureRaceEnd,
          originalEndTime: futureRaceEnd,
          status: 'BORRADOR',
          stateVersion: 1,
        },
      });
      await prismaTx.auditLog.create({
        data: {
          id: t2WinnerAuditId,
          actorId: userId,
          action: 'PR33_T2_AFTER_ABORT',
          targetEntity: 'Event',
          targetId: t2WinnerEventId,
          payload: {},
          ipAddress: '127.0.0.1',
        },
      });
      await outboxWriter.enqueue(tx, {
        recipientId: userId,
        eventType: 'GENERIC_NOTIFICATION',
        idempotencyKey: raceRollbackKey,
        title: 'Winner T2',
        message: 'Succeeds after T1 abort',
        channel: 'EMAIL',
        email: `${userId}@escuelaing.edu.co`,
      });
    });

    await new Promise((r) => setTimeout(r, 80));
    releaseRbBeforeOutbox();
    await pAbortT1;
    await pWinnerT2;
    expect(t1OutboxCreateManyCalls).toBe(0);
    expect(await appPrisma.event.findUnique({ where: { id: t1RbEventId } })).toBeNull();
    expect(await appPrisma.auditLog.findUnique({ where: { id: t1RbAuditId } })).toBeNull();
    expect(await appPrisma.event.findUnique({ where: { id: t2WinnerEventId } })).not.toBeNull();
    expect(await appPrisma.auditLog.findUnique({ where: { id: t2WinnerAuditId } })).not.toBeNull();
    expect(await appPrisma.inAppNotification.count({ where: { idempotencyKey: raceRollbackKey } })).toBe(1);
    expect(await appPrisma.notificationOutbox.count({ where: { idempotencyKey: raceRollbackKey } })).toBe(1);

    // 3. Desincronización parcial previa (solo en InApp O solo en Outbox) -> OutboxPartialIdempotencyException + rollback
    const partialInAppOnlyKey = `mc:v1:partial-inapp:${randomUUID()}`;
    const partialOutboxOnlyKey = `mc:v1:partial-outbox:${randomUUID()}`;
    await appPrisma.inAppNotification.create({
      data: {
        userId,
        idempotencyKey: partialInAppOnlyKey,
        title: 'Orphan InApp',
        message: 'Solo en in_app_notifications',
      },
    });
    await appPrisma.notificationOutbox.create({
      data: {
        recipientId: userId,
        eventType: 'GENERIC_NOTIFICATION',
        idempotencyKey: partialOutboxOnlyKey,
        channel: 'EMAIL',
        destination: `${userId}@escuelaing.edu.co`,
        subject: 'Orphan Outbox',
        content: 'Solo en notification_outbox',
      },
    });

    const rbAuditA = randomUUID();
    await expect(
      unitOfWork.execute(async (tx) => {
        const prismaTx = unwrapTransactionClient<PrismaClient>(tx);
        await prismaTx.auditLog.create({
          data: { id: rbAuditA, actorId: userId, action: 'MUST_ROLLBACK_A', targetEntity: 'User', targetId: userId, payload: {}, ipAddress: '127.0.0.1' },
        });
        await outboxWriter.enqueue(tx, {
          recipientId: userId,
          eventType: 'GENERIC_NOTIFICATION',
          idempotencyKey: partialInAppOnlyKey,
          title: 'Retry Partial A',
          message: 'Must abort',
          channel: 'EMAIL',
          email: `${userId}@escuelaing.edu.co`,
        });
      }),
    ).rejects.toThrow(OutboxPartialIdempotencyException);
    expect(await appPrisma.auditLog.findUnique({ where: { id: rbAuditA } })).toBeNull();

    const rbAuditB = randomUUID();
    await expect(
      unitOfWork.execute(async (tx) => {
        const prismaTx = unwrapTransactionClient<PrismaClient>(tx);
        await prismaTx.auditLog.create({
          data: { id: rbAuditB, actorId: userId, action: 'MUST_ROLLBACK_B', targetEntity: 'User', targetId: userId, payload: {}, ipAddress: '127.0.0.1' },
        });
        await outboxWriter.enqueue(tx, {
          recipientId: userId,
          eventType: 'GENERIC_NOTIFICATION',
          idempotencyKey: partialOutboxOnlyKey,
          title: 'Retry Partial B',
          message: 'Must abort',
          channel: 'EMAIL',
          email: `${userId}@escuelaing.edu.co`,
        });
      }),
    ).rejects.toThrow(OutboxPartialIdempotencyException);
    expect(await appPrisma.auditLog.findUnique({ where: { id: rbAuditB } })).toBeNull();
  }, 60_000);

  it('PR-3.3: valida flujos end-to-end HTTP en PgBouncer (:6432), D-03 vs updateUserStatus(false) y rollback real ante trigger en outbox', async () => {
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
    const adminDirectClient = harness.createDirectPrismaClient('admin');

    try {
      const building = await appPrisma.building.create({
        data: {
          code: `BLQ-33-${randomUUID().slice(0, 6)}`,
          name: 'Edificio PR-3.3',
          universityId: 'ECI',
          isActive: true,
        },
      });
      const adminId = randomUUID();
      const approverId = randomUUID();
      const orgId = randomUUID();
      const studentId = randomUUID();
      const reporterIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];

      await appPrisma.user.createMany({
        data: [
          { id: adminId, email: `${adminId}@escuelaing.edu.co`, role: 'ADMIN', affiliation: 'PERSONAL', isEmailVerified: true },
          { id: approverId, email: `${approverId}@escuelaing.edu.co`, role: 'MODERADOR', affiliation: 'PERSONAL', isEmailVerified: true },
          { id: orgId, email: `${orgId}@escuelaing.edu.co`, role: 'DOCENTE', affiliation: 'PERSONAL', isEmailVerified: true },
          { id: studentId, email: `${studentId}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
          ...reporterIds.map((rid) => ({
            id: rid,
            email: `${rid}@mail.escuelaing.edu.co`,
            role: 'ESTUDIANTE' as const,
            affiliation: 'ESTUDIANTE' as const,
            isEmailVerified: true,
          })),
        ],
      });
      await appPrisma.userProfile.createMany({
        data: [
          { userId: adminId, fullName: 'Admin PR33', habeasDataAcceptedAt: new Date() },
          { userId: approverId, fullName: 'Aprobador PR33', habeasDataAcceptedAt: new Date() },
          { userId: orgId, fullName: 'Org PR33', habeasDataAcceptedAt: new Date() },
          { userId: studentId, fullName: 'Est PR33', habeasDataAcceptedAt: new Date() },
          ...reporterIds.map((rid, idx) => ({
            userId: rid,
            fullName: `Rep ${idx}`,
            habeasDataAcceptedAt: new Date(),
          })),
        ],
      });
      await appPrisma.userCapability.createMany({
        data: [
          { userId: adminId, capability: 'ADMINISTRADOR' },
          { userId: approverId, capability: 'APROBADOR' },
          { userId: orgId, capability: 'PUBLICADOR' },
        ],
      });

      const tokenFor = (id: string, permissions: string[], role: string, tokenVersion = 0) =>
        `Bearer ${httpApp.jwt.sign({
          id,
          email: `${id}@escuelaing.edu.co`,
          fullName: `User ${id}`,
          role,
          affiliation: role === 'ESTUDIANTE' ? 'ESTUDIANTE' : 'PERSONAL',
          permissions,
          tokenVersion,
        })}`;

      const adminToken = tokenFor(adminId, ['ADMINISTRADOR'], 'ADMIN');
      const approverToken = tokenFor(approverId, ['APROBADOR'], 'MODERADOR');
      const studentToken = tokenFor(studentId, [], 'ESTUDIANTE');

      // 1. Register + Resend atomicity + cycleCount re-registration idempotency
      const regEmail = `pr33.${randomUUID().slice(0, 6)}@mail.escuelaing.edu.co`;
      const regHttp = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: regEmail, password: 'Password123!', fullName: 'Registro PR33', habeasDataAccepted: true },
      });
      expect(regHttp.statusCode).toBe(201);
      const registeredUser = await appPrisma.user.findUniqueOrThrow({ where: { email: regEmail } });
      expect(
        await appPrisma.notificationOutbox.count({
          where: { recipientId: registeredUser.id, eventType: 'EMAIL_VERIFICATION', maxRetries: 5 },
        }),
      ).toBe(1);

      const resendHttp = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/auth/resend-verification',
        payload: { email: regEmail },
      });
      expect(resendHttp.statusCode).toBe(200);
      expect(
        await appPrisma.notificationOutbox.count({
          where: { recipientId: registeredUser.id, eventType: 'EMAIL_VERIFICATION' },
        }),
      ).toBe(2);

      // 2. D-03 reschedule vs updateUserStatus(false) false-positive prevention
      const org2Id = randomUUID();
      await appPrisma.user.create({
        data: {
          id: org2Id,
          email: `${org2Id}@escuelaing.edu.co`,
          role: 'ESTUDIANTE',
          affiliation: 'ESTUDIANTE',
          isEmailVerified: true,
          profile: {
            create: {
              fullName: 'Org Deact',
              habeasDataAcceptedAt: new Date(),
            },
          },
        },
      });
      const org2Token = tokenFor(org2Id, [], 'ESTUDIANTE');

      const pendingStart = new Date(Date.now() + 7 * 86_400_000);
      const pendingEnd = new Date(pendingStart.getTime() + 7_200_000);
      const createPending = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: org2Token },
        payload: {
          title: 'Evento Ciclo Completo PR33',
          description: 'Descripción completa para validación PR-3.3',
          category: 'ACADEMICO',
          buildingId: building.id,
          specificLocation: 'Salón 33-A',
          startTime: pendingStart.toISOString(),
          endTime: pendingEnd.toISOString(),
          maxCapacity: 25,
          requiresRegistration: true,
        },
      });
      expect(createPending.statusCode).toBe(201);
      const eventId = createPending.json().id as string;

      // Approve first time -> stateVersion=2 (created at 1 + incremented on approve), pendingRescheduleNotice=false
      const approve1 = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${eventId}/approve`,
        headers: { authorization: approverToken },
      });
      expect(approve1.statusCode).toBe(200);
      const evtAfterApprove1 = await appPrisma.event.findUniqueOrThrow({ where: { id: eventId } });
      expect(evtAfterApprove1.stateVersion).toBe(2);
      expect(evtAfterApprove1.pendingRescheduleNotice).toBe(false);

      // Student registers -> cancels -> re-registers (cycleCount progresses 1 -> 2 -> distinct outbox keys)
      const r1 = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/registrations/events/${eventId}`,
        headers: { authorization: studentToken },
      });
      expect(r1.statusCode).toBe(201);
      const c1 = await httpApp.inject({
        method: 'DELETE',
        url: `/api/v1/registrations/events/${eventId}`,
        headers: { authorization: studentToken },
      });
      expect(c1.statusCode).toBe(200);
      const r2 = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/registrations/events/${eventId}`,
        headers: { authorization: studentToken },
      });
      expect(r2.statusCode).toBe(201);

      const regRow = await appPrisma.eventRegistration.findUniqueOrThrow({
        where: { eventId_userId: { eventId, userId: studentId } },
      });
      expect(regRow.cycleCount).toBe(2);
      expect(
        await appPrisma.notificationOutbox.count({
          where: { recipientId: studentId, eventType: 'REGISTRATION_CONFIRMED' },
        }),
      ).toBe(2);

      // Admin deactivates org2 -> event reverts PUBLICADO->PENDIENTE_APROBACION WITHOUT setting pendingRescheduleNotice!
      const deactRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/users/admin/${org2Id}/status`,
        headers: { authorization: adminToken },
        payload: { isActive: false, reason: 'Suspensión preventiva PR33' },
      });
      expect(deactRes.statusCode).toBe(200);
      const evtAfterDeact = await appPrisma.event.findUniqueOrThrow({ where: { id: eventId } });
      expect(evtAfterDeact.status).toBe('PENDIENTE_APROBACION');
      expect(evtAfterDeact.pendingRescheduleNotice).toBe(false);
      expect(
        await appPrisma.notificationOutbox.count({
          where: { recipientId: approverId, eventType: 'USER_ORGANIZER_DEACTIVATED_ALERT' },
        }),
      ).toBeGreaterThanOrEqual(1);

      // Reactivate org2 and re-approve event -> attendee IS confirmed, MUST NOT emit EVENT_RESCHEDULED!
      const reactRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/users/admin/${org2Id}/status`,
        headers: { authorization: adminToken },
        payload: { isActive: true, reason: 'Reactivación PR33' },
      });
      expect(reactRes.statusCode).toBe(200);
      const reactivatedOrg2 = await appPrisma.user.findUniqueOrThrow({ where: { id: org2Id } });
      const org2ActiveToken = tokenFor(org2Id, [], 'ESTUDIANTE', reactivatedOrg2.tokenVersion);
      const approve2 = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${eventId}/approve`,
        headers: { authorization: approverToken },
      });
      expect(approve2.statusCode).toBe(200);
      expect(
        await appPrisma.notificationOutbox.count({
          where: { recipientId: studentId, eventType: 'EVENT_RESCHEDULED' },
        }),
      ).toBe(0);

      // Now org2 edits event space/time (D-03) -> pendingRescheduleNotice=true -> re-approve -> emits EVENT_RESCHEDULED!
      const newStart = new Date(pendingStart.getTime() + 86_400_000);
      const newEnd = new Date(newStart.getTime() + 7_200_000);
      const updateD03 = await httpApp.inject({
        method: 'PUT',
        url: `/api/v1/events/${eventId}`,
        headers: { authorization: org2ActiveToken },
        payload: {
          specificLocation: 'Auditorio Reprogramado 33-B',
          startTime: newStart.toISOString(),
          endTime: newEnd.toISOString(),
        },
      });
      expect(updateD03.statusCode).toBe(200);
      expect((await appPrisma.event.findUniqueOrThrow({ where: { id: eventId } })).pendingRescheduleNotice).toBe(true);

      const approve3 = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${eventId}/approve`,
        headers: { authorization: approverToken },
      });
      expect(approve3.statusCode).toBe(200);
      expect((await appPrisma.event.findUniqueOrThrow({ where: { id: eventId } })).pendingRescheduleNotice).toBe(false);
      expect(
        await appPrisma.notificationOutbox.count({
          where: { recipientId: studentId, eventType: 'EVENT_RESCHEDULED' },
        }),
      ).toBe(1);

      // 2B. Moderación rechazo normal + ciclo completo D-03 -> reject -> PATCH submit=true (mismo UUID) -> approve
      const rejStandalone = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: org2ActiveToken },
        payload: {
          title: 'Propuesta Rechazo Normal PR33',
          description: 'Propuesta de prueba para rechazo formal en PG16.',
          category: 'CULTURAL',
          buildingId: building.id,
          specificLocation: 'Salón 33-Rej',
          startTime: new Date(pendingStart.getTime() + 2 * 86_400_000).toISOString(),
          endTime: new Date(pendingStart.getTime() + 2 * 86_400_000 + 3_600_000).toISOString(),
          maxCapacity: 20,
          requiresRegistration: true,
        },
      });
      expect(rejStandalone.statusCode).toBe(201);
      const rejStandaloneId = rejStandalone.json().id as string;

      const rejNormalRes = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${rejStandaloneId}/reject`,
        headers: { authorization: approverToken },
        payload: { reason: 'Documentación logística incompleta para el auditorio.' },
      });
      expect(rejNormalRes.statusCode).toBe(200);
      const rejStandaloneRow = await appPrisma.event.findUniqueOrThrow({ where: { id: rejStandaloneId } });
      expect(rejStandaloneRow.status).toBe('RECHAZADO');
      expect(rejStandaloneRow.stateVersion).toBe(2);
      const rejOutboxStandalone = await appPrisma.notificationOutbox.findMany({
        where: { recipientId: org2Id, eventType: 'EVENT_REJECTED' },
      });
      expect(rejOutboxStandalone.some((m) => m.idempotencyKey?.endsWith(':sv2'))).toBe(true);

      // Autorrechazo en moderación rechazado con 403 sin mutar estado ni auditar (incluyendo validación FOR UPDATE en repo)
      const selfPropRes = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: approverToken },
        payload: {
          title: 'Propuesta Propia Aprobador PR33',
          description: 'Usada para validar rechazo de autorrechazo en PG16.',
          category: 'ACADEMICO',
          buildingId: building.id,
          specificLocation: 'Salón Self-33',
          startTime: new Date(pendingStart.getTime() + 10 * 86_400_000).toISOString(),
          endTime: new Date(pendingStart.getTime() + 10 * 86_400_000 + 3_600_000).toISOString(),
          asDraft: true,
        },
      });
      expect(selfPropRes.statusCode).toBe(201);
      const selfPropId = selfPropRes.json().id as string;
      await appPrisma.event.update({ where: { id: selfPropId }, data: { status: 'PENDIENTE_APROBACION' } });
      const selfRejHttp = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${selfPropId}/reject`,
        headers: { authorization: approverToken },
        payload: { reason: 'Intento de autorrechazo sobre propuesta propia en PG16.' },
      });
      expect(selfRejHttp.statusCode).toBe(403);
      expect((await appPrisma.event.findUniqueOrThrow({ where: { id: selfPropId } })).status).toBe(
        'PENDIENTE_APROBACION',
      );

      // Ciclo completo D-03 -> reject -> PATCH submit=true (mismo UUID) -> approve
      const svBeforeD03RejectCycle = (await appPrisma.event.findUniqueOrThrow({ where: { id: eventId } })).stateVersion;
      const d03ShiftStart = new Date(pendingStart.getTime() + 3 * 86_400_000);
      const d03ShiftEnd = new Date(d03ShiftStart.getTime() + 7_200_000);
      const d03Res2 = await httpApp.inject({
        method: 'PUT',
        url: `/api/v1/events/${eventId}`,
        headers: { authorization: org2ActiveToken },
        payload: {
          specificLocation: 'Auditorio 33-C D03',
          startTime: d03ShiftStart.toISOString(),
          endTime: d03ShiftEnd.toISOString(),
        },
      });
      expect(d03Res2.statusCode).toBe(200);
      const evtD03Pending = await appPrisma.event.findUniqueOrThrow({ where: { id: eventId } });
      expect(evtD03Pending.status).toBe('PENDIENTE_APROBACION');
      expect(evtD03Pending.pendingRescheduleNotice).toBe(true);
      expect(evtD03Pending.stateVersion).toBe(svBeforeD03RejectCycle + 1);

      const d03Reject = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${eventId}/reject`,
        headers: { authorization: approverToken },
        payload: { reason: 'Ajustar franja horaria por mantenimiento institucional.' },
      });
      expect(d03Reject.statusCode).toBe(200);
      const evtD03Rejected = await appPrisma.event.findUniqueOrThrow({ where: { id: eventId } });
      expect(evtD03Rejected.status).toBe('RECHAZADO');
      expect(evtD03Rejected.pendingRescheduleNotice).toBe(true);
      expect(evtD03Rejected.stateVersion).toBe(svBeforeD03RejectCycle + 2);
      const outboxAfterD03Rej = await appPrisma.notificationOutbox.findMany({
        where: { recipientId: org2Id, eventType: 'EVENT_REJECTED' },
      });
      expect(outboxAfterD03Rej.some((m) => m.idempotencyKey?.endsWith(`:sv${evtD03Rejected.stateVersion}`))).toBe(true);

      const d03ResubmitStart = new Date(d03ShiftStart.getTime() + 3_600_000);
      const d03ResubmitEnd = new Date(d03ResubmitStart.getTime() + 7_200_000);
      const d03PatchResubmit = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/events/${eventId}`,
        headers: { authorization: org2ActiveToken },
        payload: {
          specificLocation: 'Auditorio Corregido 33-D',
          startTime: d03ResubmitStart.toISOString(),
          endTime: d03ResubmitEnd.toISOString(),
          submit: true,
        },
      });
      expect(d03PatchResubmit.statusCode).toBe(200);
      expect(d03PatchResubmit.json().id).toBe(eventId);
      const evtD03Resubmitted = await appPrisma.event.findUniqueOrThrow({ where: { id: eventId } });
      expect(evtD03Resubmitted.status).toBe('PENDIENTE_APROBACION');
      expect(evtD03Resubmitted.rejectionReason).toBeNull();
      expect(evtD03Resubmitted.pendingRescheduleNotice).toBe(true);
      expect(evtD03Resubmitted.stateVersion).toBe(svBeforeD03RejectCycle + 3);
      const resubSubmittedOutbox = await appPrisma.notificationOutbox.findMany({
        where: { recipientId: approverId, eventType: 'EVENT_PROPOSAL_SUBMITTED' },
      });
      expect(
        resubSubmittedOutbox.some((m) => m.idempotencyKey?.endsWith(`:sv${evtD03Resubmitted.stateVersion}`)),
      ).toBe(true);

      const d03Reapprove = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${eventId}/approve`,
        headers: { authorization: approverToken },
      });
      expect(d03Reapprove.statusCode).toBe(200);
      const evtD03Reapproved = await appPrisma.event.findUniqueOrThrow({ where: { id: eventId } });
      expect(evtD03Reapproved.status).toBe('PUBLICADO');
      expect(evtD03Reapproved.pendingRescheduleNotice).toBe(false);
      expect(evtD03Reapproved.stateVersion).toBe(svBeforeD03RejectCycle + 4);

      const approvedSvOutbox = await appPrisma.notificationOutbox.findMany({
        where: { recipientId: org2Id, eventType: 'EVENT_APPROVED' },
      });
      expect(approvedSvOutbox.some((m) => m.idempotencyKey?.endsWith(`:sv${evtD03Reapproved.stateVersion}`))).toBe(true);
      const reschedSvOutbox = await appPrisma.notificationOutbox.findMany({
        where: { recipientId: studentId, eventType: 'EVENT_RESCHEDULED' },
      });
      expect(reschedSvOutbox.some((m) => m.idempotencyKey?.endsWith(`:sv${evtD03Reapproved.stateVersion}`))).toBe(true);
      expect(reschedSvOutbox).toHaveLength(2);

      // Propuesta pendiente dedicada para probar rollback real de approveProposal y rejectProposal ante fallo Outbox
      const modRollbackCreate = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: org2ActiveToken },
        payload: {
          title: 'Propuesta Rollback Moderación PR33',
          description: 'Se mantendrá PENDIENTE_APROBACION si falla notification_outbox.',
          category: 'ACADEMICO',
          buildingId: building.id,
          specificLocation: 'Salón RB-MOD-33',
          startTime: new Date(pendingStart.getTime() + 6 * 86_400_000).toISOString(),
          endTime: new Date(pendingStart.getTime() + 6 * 86_400_000 + 3_600_000).toISOString(),
          maxCapacity: 15,
          requiresRegistration: true,
        },
      });
      expect(modRollbackCreate.statusCode).toBe(201);
      const modRbId = modRollbackCreate.json().id as string;

      // Q&A + 3-report threshold (4th does not duplicate alert)
      const qHttp = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/qa/events/${eventId}/questions`,
        headers: { authorization: studentToken },
        payload: { question: '¿Tiene transmisión en vivo PR33?' },
      });
      expect(qHttp.statusCode).toBe(201);
      const questionId = qHttp.json().id as string;
      const ansHttp = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/qa/questions/${questionId}/answer`,
        headers: { authorization: org2ActiveToken },
        payload: { answer: 'Sí, transmisión institucional confirmada.' },
      });
      expect(ansHttp.statusCode).toBe(200);
      expect(
        await appPrisma.notificationOutbox.count({
          where: { recipientId: org2Id, eventType: 'QA_NEW_QUESTION' },
        }),
      ).toBe(1);
      expect(
        await appPrisma.notificationOutbox.count({
          where: { recipientId: studentId, eventType: 'QA_QUESTION_ANSWERED' },
        }),
      ).toBe(1);

      for (const rid of reporterIds) {
        const repRes = await httpApp.inject({
          method: 'POST',
          url: `/api/v1/events/${eventId}/reports`,
          headers: { authorization: tokenFor(rid, [], 'ESTUDIANTE') },
          payload: { reason: 'SPAM_O_DUPLICADO', description: 'Reporte integración PR-3.3' },
        });
        expect(repRes.statusCode).toBe(201);
      }
      expect(
        await appPrisma.notificationOutbox.count({
          where: { recipientId: approverId, eventType: 'EVENT_REPORT_THRESHOLD_REACHED' },
        }),
      ).toBe(1);

      // 3. Rollback atómico real mediante TRIGGER BEFORE INSERT en notification_outbox
      await adminDirectClient.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION "events_schema"."pr33_fail_outbox_insert"()
        RETURNS TRIGGER AS $$
        BEGIN
          RAISE EXCEPTION 'SIMULATED_OUTBOX_FAILURE';
        END;
        $$ LANGUAGE plpgsql;
      `);
      await adminDirectClient.$executeRawUnsafe(`
        CREATE TRIGGER "pr33_force_outbox_rollback_trg"
        BEFORE INSERT ON "events_schema"."notification_outbox"
        FOR EACH ROW EXECUTE FUNCTION "events_schema"."pr33_fail_outbox_insert"();
      `);

      try {
        // A. Auth register rollback
        const rbRegEmail = `rb.${randomUUID().slice(0, 6)}@mail.escuelaing.edu.co`;
        const rbRegHttp = await httpApp.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email: rbRegEmail, password: 'Password123!', fullName: 'Rollback User', habeasDataAccepted: true },
        });
        expect(rbRegHttp.statusCode).toBeGreaterThanOrEqual(500);
        expect(await appPrisma.user.findUnique({ where: { email: rbRegEmail } })).toBeNull();

        // B. Create proposal rollback (must alert APROBADOR -> fails trigger -> no event row)
        const rbCreateTitle = `Rollback Event ${randomUUID().slice(0, 6)}`;
        const rbCreate = await httpApp.inject({
          method: 'POST',
          url: '/api/v1/events',
          headers: { authorization: org2ActiveToken },
          payload: {
            title: rbCreateTitle,
            description: 'Debe hacer rollback completo si falla outbox',
            category: 'ACADEMICO',
            buildingId: building.id,
            specificLocation: 'Salón RB-1',
            startTime: new Date(pendingStart.getTime() + 4 * 86_400_000).toISOString(),
            endTime: new Date(pendingStart.getTime() + 4 * 86_400_000 + 3_600_000).toISOString(),
            maxCapacity: 10,
            requiresRegistration: true,
          },
        });
        expect(rbCreate.statusCode).toBeGreaterThanOrEqual(500);
        expect(await appPrisma.event.findFirst({ where: { title: rbCreateTitle } })).toBeNull();

        // C. ReserveSeat rollback (studentId2 has 0 registrations and capacity stays untouched)
        const student2Token = tokenFor(reporterIds[0]!, [], 'ESTUDIANTE');
        const capBeforeRb = (await appPrisma.event.findUniqueOrThrow({ where: { id: eventId } })).availableCapacity;
        const rbSeat = await httpApp.inject({
          method: 'POST',
          url: `/api/v1/registrations/events/${eventId}`,
          headers: { authorization: student2Token },
        });
        expect(rbSeat.statusCode).toBeGreaterThanOrEqual(500);
        expect((await appPrisma.event.findUniqueOrThrow({ where: { id: eventId } })).availableCapacity).toBe(capBeforeRb);
        expect(
          await appPrisma.eventRegistration.findUnique({
            where: { eventId_userId: { eventId, userId: reporterIds[0]! } },
          }),
        ).toBeNull();

        // D. QA askQuestion rollback
        const qCountBefore = await appPrisma.eventQuestion.count({ where: { eventId } });
        const rbAsk = await httpApp.inject({
          method: 'POST',
          url: `/api/v1/qa/events/${eventId}/questions`,
          headers: { authorization: studentToken },
          payload: { question: '¿Esta pregunta se revierte si falla el outbox?' },
        });
        expect(rbAsk.statusCode).toBeGreaterThanOrEqual(500);
        expect(await appPrisma.eventQuestion.count({ where: { eventId } })).toBe(qCountBefore);

        // E. updateUserStatus(false) rollback (org2 remains active & event stays PUBLICADO)
        const rbDeact = await httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/users/admin/${org2Id}/status`,
          headers: { authorization: adminToken },
          payload: { isActive: false, reason: 'Rollback de desactivación' },
        });
        expect(rbDeact.statusCode).toBeGreaterThanOrEqual(500);
        expect((await appPrisma.user.findUniqueOrThrow({ where: { id: org2Id } })).isActive).toBe(true);
        expect((await appPrisma.event.findUniqueOrThrow({ where: { id: eventId } })).status).toBe('PUBLICADO');

        // F. approveProposal y rejectProposal rollback ante fallo Outbox (sin mutar status, stateVersion ni AuditLog/InApp)
        const modAuditBefore = await appPrisma.auditLog.count({ where: { targetId: modRbId } });
        const modInAppBefore = await appPrisma.inAppNotification.count({ where: { userId: org2Id } });
        const modSvBefore = (await appPrisma.event.findUniqueOrThrow({ where: { id: modRbId } })).stateVersion;

        const rbApprove = await httpApp.inject({
          method: 'POST',
          url: `/api/v1/moderation/proposals/${modRbId}/approve`,
          headers: { authorization: approverToken },
        });
        expect(rbApprove.statusCode).toBeGreaterThanOrEqual(500);

        const rbReject = await httpApp.inject({
          method: 'POST',
          url: `/api/v1/moderation/proposals/${modRbId}/reject`,
          headers: { authorization: approverToken },
          payload: { reason: 'Motivo de rechazo que debe revertirse atómicamente.' },
        });
        expect(rbReject.statusCode).toBeGreaterThanOrEqual(500);

        const modAfterRb = await appPrisma.event.findUniqueOrThrow({ where: { id: modRbId } });
        expect(modAfterRb.status).toBe('PENDIENTE_APROBACION');
        expect(modAfterRb.rejectionReason).toBeNull();
        expect(modAfterRb.stateVersion).toBe(modSvBefore);
        expect(await appPrisma.auditLog.count({ where: { targetId: modRbId } })).toBe(modAuditBefore);
        expect(await appPrisma.inAppNotification.count({ where: { userId: org2Id } })).toBe(modInAppBefore);
      } finally {
        await adminDirectClient.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS "pr33_force_outbox_rollback_trg" ON "events_schema"."notification_outbox"`,
        ).catch(() => undefined);
        await adminDirectClient.$executeRawUnsafe(
          `DROP FUNCTION IF EXISTS "events_schema"."pr33_fail_outbox_insert"()`,
        ).catch(() => undefined);
      }

      // 4. ARCO admin export & anonymization use INotificationUserLifecyclePort cleanly after trigger removed
      const exportRes = await httpApp.inject({
        method: 'GET',
        url: `/api/v1/admin/users/${studentId}/data-export?ticketReference=RAD-PR33-1`,
        headers: { authorization: adminToken },
      });
      expect(exportRes.statusCode).toBe(200);
      expect(Array.isArray(exportRes.json().notifications)).toBe(true);
      expect(exportRes.json().notifications.length).toBeGreaterThanOrEqual(1);

      const anonRes = await httpApp.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${studentId}/anonymize`,
        headers: { authorization: adminToken },
        payload: { requestReference: 'RAD-PR33-ANON', reason: 'Ejercicio de supresión ARCO PR-3.3' },
      });
      expect(anonRes.statusCode).toBe(200);
      expect(await appPrisma.inAppNotification.count({ where: { userId: studentId } })).toBe(0);
    } finally {
      await adminDirectClient.$disconnect().catch(() => undefined);
      await httpApp.close().catch(() => undefined);
    }
  }, 60_000);

  it('PR-3.3 H-1/H-2/H-3: valida concurrencia de espacios (expectedSpace/edificio activo), límite RN-018 con pg_advisory_xact_lock y fábricas con { prisma }', async () => {
    const appConfig: AppConfig = {
      nodeEnv: 'test',
      port: 0,
      databaseUrl: harness.databaseUrl,
      jwtSecret: 'test_pgbouncer_h123_secret_123456',
      qrHmacSecret: 'test_pgbouncer_h123_qr_123456',
      corsOrigin: false,
      emailFrom: 'test@ecimycampus.dev',
      allowLocalLogin: true,
      allowLocalRegistration: true,
      requireEmailVerification: false,
    };

    const httpApp = await buildApp(appConfig, (logger) => buildContainer(appConfig, logger));
    const h3DefaultsApp = await buildApp(appConfig, (logger) => ({
      modules: [
        createModerationModule({ prisma: appPrisma }),
        createQaModule({ prisma: appPrisma }),
        createUsersModule(appPrisma, logger),
        createAdminPermissionsModule(appPrisma, logger),
      ],
      dispose: async () => {},
    }));

    try {
      const buildingA = await appPrisma.building.create({
        data: {
          code: `BLQ-H1A-${randomUUID().slice(0, 6)}`,
          name: 'Edificio H1 A',
          universityId: 'ECI',
          isActive: true,
        },
      });
      const buildingB = await appPrisma.building.create({
        data: {
          code: `BLQ-H1B-${randomUUID().slice(0, 6)}`,
          name: 'Edificio H1 B',
          universityId: 'ECI',
          isActive: true,
        },
      });

      const approverId = randomUUID();
      const adminH3Id = randomUUID();
      const orgSpaceId = randomUUID();
      const studentA = randomUUID();
      const studentC = randomUUID();
      const studentD = randomUUID();
      const studentE = randomUUID();
      const pubExemptId = randomUUID();
      const askerId = randomUUID();

      await appPrisma.user.createMany({
        data: [
          { id: approverId, email: `${approverId}@escuelaing.edu.co`, role: 'MODERADOR', affiliation: 'PERSONAL', isEmailVerified: true },
          { id: adminH3Id, email: `${adminH3Id}@escuelaing.edu.co`, role: 'ADMIN', affiliation: 'PERSONAL', isEmailVerified: true },
          { id: orgSpaceId, email: `${orgSpaceId}@escuelaing.edu.co`, role: 'DOCENTE', affiliation: 'PERSONAL', isEmailVerified: true },
          { id: pubExemptId, email: `${pubExemptId}@escuelaing.edu.co`, role: 'DOCENTE', affiliation: 'PERSONAL', isEmailVerified: true },
          { id: studentA, email: `${studentA}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
          { id: studentC, email: `${studentC}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
          { id: studentD, email: `${studentD}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
          { id: studentE, email: `${studentE}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
          { id: askerId, email: `${askerId}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
        ],
      });
      await appPrisma.userProfile.createMany({
        data: [
          { userId: approverId, fullName: 'Aprobador H123', habeasDataAcceptedAt: new Date() },
          { userId: adminH3Id, fullName: 'Admin H3', habeasDataAcceptedAt: new Date() },
          { userId: orgSpaceId, fullName: 'Org Espacio H1', habeasDataAcceptedAt: new Date() },
          { userId: pubExemptId, fullName: 'Pub Exento H2', habeasDataAcceptedAt: new Date() },
          { userId: studentA, fullName: 'Est A', habeasDataAcceptedAt: new Date() },
          { userId: studentC, fullName: 'Est C', habeasDataAcceptedAt: new Date() },
          { userId: studentD, fullName: 'Est D', habeasDataAcceptedAt: new Date() },
          { userId: studentE, fullName: 'Est E', habeasDataAcceptedAt: new Date() },
          { userId: askerId, fullName: 'Asker H3', habeasDataAcceptedAt: new Date() },
        ],
      });
      await appPrisma.userCapability.createMany({
        data: [
          { userId: approverId, capability: 'APROBADOR' },
          { userId: adminH3Id, capability: 'ADMINISTRADOR' },
          { userId: pubExemptId, capability: 'PUBLICADOR' },
        ],
      });

      const signToken = (
        appInst: typeof httpApp,
        id: string,
        permissions: string[],
        role: 'ESTUDIANTE' | 'DOCENTE' | 'MODERADOR' | 'ADMIN',
      ) =>
        `Bearer ${appInst.jwt.sign({
          id,
          email: `${id}@escuelaing.edu.co`,
          fullName: id,
          role,
          permissions,
          tokenVersion: 0,
        })}`;

      const approverToken = signToken(httpApp, approverId, ['APROBADOR'], 'MODERADOR');
      const orgSpaceToken = signToken(httpApp, orgSpaceId, [], 'DOCENTE');
      const pubExemptToken = signToken(httpApp, pubExemptId, ['PUBLICADOR'], 'DOCENTE');
      const studentAToken = signToken(httpApp, studentA, [], 'ESTUDIANTE');
      const studentCToken = signToken(httpApp, studentC, [], 'ESTUDIANTE');
      const studentDToken = signToken(httpApp, studentD, [], 'ESTUDIANTE');
      const studentEToken = signToken(httpApp, studentE, [], 'ESTUDIANTE');

      const baseStart = new Date(Date.now() + 14 * 86_400_000);
      const baseEnd = new Date(baseStart.getTime() + 7_200_000);

      // ---- H-1.1: Reubicación concurrente antes de entrar a TX provoca 409 en PATCH { submit: true } sin cambio de edificio ----
      const raceEventId = randomUUID();
      await appPrisma.event.create({
        data: {
          id: raceEventId,
          title: 'Evento Carrera Espacio H1',
          description: 'Prueba determinista expectedSpace en PgBouncer',
          category: 'ACADEMICO',
          organizerId: orgSpaceId,
          organizerName: 'Org Espacio H1',
          buildingId: buildingA.id,
          specificLocation: 'Salón H1-101',
          startTime: baseStart,
          endTime: baseEnd,
          originalEndTime: baseEnd,
          status: 'BORRADOR',
          stateVersion: 1,
        },
      });

      let signalPreTxRead!: () => void;
      const preTxReadReached = new Promise<void>((r) => {
        signalPreTxRead = r;
      });
      let releaseAfterRelocate!: () => void;
      const waitAfterRelocate = new Promise<void>((r) => {
        releaseAfterRelocate = r;
      });

      const baseEventRepo = new PrismaEventRepository(appPrisma, new EventEntityMapper());
      const pausedFindByIdRepo = new Proxy(baseEventRepo, {
        get(target, prop, receiver) {
          if (prop === 'findById') {
            return async (id: string, tx?: TransactionContext) => {
              const found = await target.findById(id, tx);
              if (!tx && id === raceEventId) {
                signalPreTxRead();
                await waitAfterRelocate;
              }
              return found;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const pausedEventsService = new EventsServiceImpl(
        pausedFindByIdRepo,
        new PrismaEventsRegistrationReadRepo(appPrisma, new EventEntityMapper()),
        new PrismaEventReportRepository(appPrisma, new EventEntityMapper()),
        new EventValidatorImpl(new PrismaEventReportRepository(appPrisma, new EventEntityMapper())),
        { publish: () => undefined },
        new EventConflictServiceImpl(pausedFindByIdRepo),
        new ImageUploadServiceImpl(),
        undefined,
        undefined,
        pausedFindByIdRepo,
        undefined,
        new PrismaUnitOfWork(appPrisma),
        new PrismaTransactionalOutboxWriter(appPrisma),
      );

      const submitPromise = pausedEventsService
        .updateEvent(
          raceEventId,
          {},
          {
            id: orgSpaceId,
            email: `${orgSpaceId}@escuelaing.edu.co`,
            fullName: 'Org Espacio H1',
            affiliation: 'PERSONAL',
            permissions: [],
            tokenVersion: 0,
            role: 'DOCENTE',
            facultyId: null,
            isAuthorizedOrganizer: false,
          },
          { submit: true },
        )
        .then(
          () => ({ ok: true as const }),
          (err: unknown) => ({ ok: false as const, err }),
        );

      await preTxReadReached;
      const relocateRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/events/${raceEventId}/relocate`,
        headers: { authorization: orgSpaceToken },
        payload: { buildingId: buildingB.id, specificLocation: 'Auditorio H1-B' },
      });
      expect(relocateRes.statusCode).toBe(200);
      releaseAfterRelocate();

      const submitRaceResult = await submitPromise;
      expect(submitRaceResult.ok).toBe(false);
      if (!submitRaceResult.ok) {
        expect((submitRaceResult.err as { statusCode?: number }).statusCode).toBe(409);
      }
      const afterRaceRow = await appPrisma.event.findUniqueOrThrow({ where: { id: raceEventId } });
      expect(afterRaceRow.status).toBe('BORRADOR');
      expect(afterRaceRow.buildingId).toBe(buildingB.id);
      expect(afterRaceRow.specificLocation).toBe('Auditorio H1-B');

      // ---- H-1.2 & H-1.3: Edificio desactivado bloquea tanto PATCH { submit: true } como cambio de horario manteniendo el mismo edificio ----
      const rejectedForInactive = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: orgSpaceToken },
        payload: {
          title: 'Propuesta Edificio H1',
          description: 'Evento para validar desactivación de edificio en TX',
          category: 'ACADEMICO',
          buildingId: buildingA.id,
          specificLocation: 'Salón Inactivo H1',
          startTime: new Date(baseStart.getTime() + 86_400_000).toISOString(),
          endTime: new Date(baseEnd.getTime() + 86_400_000).toISOString(),
        },
      });
      expect(rejectedForInactive.statusCode).toBe(201);
      const inactiveTestEvtId = rejectedForInactive.json().id as string;

      const rejectFirst = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${inactiveTestEvtId}/reject`,
        headers: { authorization: approverToken },
        payload: { reason: 'Ajustar detalles antes de reenviar con edificio activo.' },
      });
      expect(rejectFirst.statusCode).toBe(200);

      // Desactivamos el edificio directamente en BD antes de intentar submit=true o editar horario
      await appPrisma.building.update({ where: { id: buildingA.id }, data: { isActive: false } });

      const submitInactiveRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/events/${inactiveTestEvtId}`,
        headers: { authorization: orgSpaceToken },
        payload: { submit: true },
      });
      expect(submitInactiveRes.statusCode).toBe(422);

      const schedInactiveRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/events/${inactiveTestEvtId}`,
        headers: { authorization: orgSpaceToken },
        payload: {
          startTime: new Date(baseStart.getTime() + 2 * 86_400_000).toISOString(),
          endTime: new Date(baseEnd.getTime() + 2 * 86_400_000).toISOString(),
        },
      });
      expect(schedInactiveRes.statusCode).toBe(422);
      expect((await appPrisma.event.findUniqueOrThrow({ where: { id: inactiveTestEvtId } })).status).toBe('RECHAZADO');

      // Reactivar buildingA y validar que PATCH submit=true sin buildingId exitoso sobre RECHAZADO transiciona a PENDIENTE_APROBACION
      await appPrisma.building.update({ where: { id: buildingA.id }, data: { isActive: true } });
      const submitValidAfterReactivate = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/events/${inactiveTestEvtId}`,
        headers: { authorization: orgSpaceToken },
        payload: { submit: true },
      });
      expect(submitValidAfterReactivate.statusCode).toBe(200);
      expect(submitValidAfterReactivate.json().status).toBe('PENDIENTE_APROBACION');

      // ---- H-2 (RN-018): 3 propuestas permitidas, 4ª rechazada (POST y PATCH submit=true) ----
      for (let idx = 0; idx < 3; idx += 1) {
        const res = await httpApp.inject({
          method: 'POST',
          url: '/api/v1/events',
          headers: { authorization: studentAToken },
          payload: {
            title: `RN018 EstA #${idx + 1}`,
            description: 'Propuesta dentro del límite anti-spam',
            category: 'ACADEMICO',
            buildingId: buildingB.id,
            specificLocation: `Salón RN18-A-${idx}`,
            startTime: new Date(baseStart.getTime() + (3 + idx) * 86_400_000).toISOString(),
            endTime: new Date(baseEnd.getTime() + (3 + idx) * 86_400_000).toISOString(),
          },
        });
        expect(res.statusCode).toBe(201);
      }
      const fourthPostRes = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: studentAToken },
        payload: {
          title: 'RN018 EstA #4',
          description: 'Debe rechazarse por límite RN-018',
          category: 'ACADEMICO',
          buildingId: buildingB.id,
          specificLocation: 'Salón RN18-A-4',
          startTime: new Date(baseStart.getTime() + 7 * 86_400_000).toISOString(),
          endTime: new Date(baseEnd.getTime() + 7 * 86_400_000).toISOString(),
        },
      });
      expect(fourthPostRes.statusCode).toBe(422);

      const draftA = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: studentAToken },
        payload: {
          title: 'RN018 Borrador #4',
          description: 'Borrador permitido pero submit rechazado por RN-018',
          category: 'ACADEMICO',
          buildingId: buildingB.id,
          specificLocation: 'Salón RN18-A-Draft',
          startTime: new Date(baseStart.getTime() + 8 * 86_400_000).toISOString(),
          endTime: new Date(baseEnd.getTime() + 8 * 86_400_000).toISOString(),
          asDraft: true,
        },
      });
      expect(draftA.statusCode).toBe(201);
      const fourthSubmitRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/events/${draftA.json().id as string}`,
        headers: { authorization: studentAToken },
        payload: { submit: true },
      });
      expect(fourthSubmitRes.statusCode).toBe(422);
      expect(await appPrisma.event.count({ where: { organizerId: studentA, status: 'PENDIENTE_APROBACION' } })).toBe(3);

      // ---- H-2: Dos solicitudes concurrentes cuando ya existen 2 propuestas pendientes -> exactamente 1 pasa ----
      for (let idx = 0; idx < 2; idx += 1) {
        const res = await httpApp.inject({
          method: 'POST',
          url: '/api/v1/events',
          headers: { authorization: studentCToken },
          payload: {
            title: `RN018 EstC #${idx + 1}`,
            description: 'Base 2 pendientes para carrera RN-018',
            category: 'ACADEMICO',
            buildingId: buildingB.id,
            specificLocation: `Salón RN18-C-${idx}`,
            startTime: new Date(baseStart.getTime() + (9 + idx) * 86_400_000).toISOString(),
            endTime: new Date(baseEnd.getTime() + (9 + idx) * 86_400_000).toISOString(),
          },
        });
        expect(res.statusCode).toBe(201);
      }
      const draftC = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: studentCToken },
        payload: {
          title: 'RN018 EstC Borrador Carrera',
          description: 'Compite vía PATCH submit=true contra POST concurrente',
          category: 'ACADEMICO',
          buildingId: buildingB.id,
          specificLocation: 'Salón RN18-C-Draft',
          startTime: new Date(baseStart.getTime() + 11 * 86_400_000).toISOString(),
          endTime: new Date(baseEnd.getTime() + 11 * 86_400_000).toISOString(),
          asDraft: true,
        },
      });
      expect(draftC.statusCode).toBe(201);

      const [raceCreateC, raceSubmitC] = await Promise.all([
        httpApp.inject({
          method: 'POST',
          url: '/api/v1/events',
          headers: { authorization: studentCToken },
          payload: {
            title: 'RN018 EstC POST Carrera',
            description: 'Compite vía POST concurrente contra PATCH submit=true',
            category: 'ACADEMICO',
            buildingId: buildingB.id,
            specificLocation: 'Salón RN18-C-PostRace',
            startTime: new Date(baseStart.getTime() + 12 * 86_400_000).toISOString(),
            endTime: new Date(baseEnd.getTime() + 12 * 86_400_000).toISOString(),
          },
        }),
        httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/events/${draftC.json().id as string}`,
          headers: { authorization: studentCToken },
          payload: { submit: true },
        }),
      ]);
      const statusesC = [raceCreateC.statusCode, raceSubmitC.statusCode].sort((a, b) => a - b);
      expect(statusesC.filter((s) => s < 300)).toHaveLength(1);
      expect(statusesC.filter((s) => s === 422)).toHaveLength(1);
      expect(await appPrisma.event.count({ where: { organizerId: studentC, status: 'PENDIENTE_APROBACION' } })).toBe(3);

      // ---- H-2: Organizadores diferentes no se bloquean entre sí mientras el lock de D está tomado ----
      let signalLockD!: () => void;
      const lockDAcquired = new Promise<void>((r) => {
        signalLockD = r;
      });
      let releaseLockD!: () => void;
      const waitLockD = new Promise<void>((r) => {
        releaseLockD = r;
      });
      const lockScopeKeyD = `event_org_pending_quota:${studentD}`;
      const holdLockPromise = appPrisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockScopeKeyD}), hashtext(${studentD}))`;
        signalLockD();
        await waitLockD;
      });

      await lockDAcquired;
      const studentECreate = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: studentEToken },
        payload: {
          title: 'Evento EstE Sin Bloqueo',
          description: 'Organizador E debe avanzar sin esperar el lock de D',
          category: 'CULTURAL',
          buildingId: buildingB.id,
          specificLocation: 'Salón E-Free',
          startTime: new Date(baseStart.getTime() + 13 * 86_400_000).toISOString(),
          endTime: new Date(baseEnd.getTime() + 13 * 86_400_000).toISOString(),
        },
      });
      expect(studentECreate.statusCode).toBe(201);

      let studentDResolvedEarly = false;
      const studentDBlockedReq = httpApp
        .inject({
          method: 'POST',
          url: '/api/v1/events',
          headers: { authorization: studentDToken },
          payload: {
            title: 'Evento EstD Serializado',
            description: 'Espera liberación del advisory lock propio de D',
            category: 'ACADEMICO',
            buildingId: buildingB.id,
            specificLocation: 'Salón D-Wait',
            startTime: new Date(baseStart.getTime() + 14 * 86_400_000).toISOString(),
            endTime: new Date(baseEnd.getTime() + 14 * 86_400_000).toISOString(),
          },
        })
        .then((res) => {
          studentDResolvedEarly = true;
          return res;
        });
      await new Promise((r) => setTimeout(r, 80));
      expect(studentDResolvedEarly).toBe(false);
      releaseLockD();
      await holdLockPromise;
      expect((await studentDBlockedReq).statusCode).toBe(201);

      // ---- H-2: PUBLICADOR exento de límite de 3 propuestas ----
      for (let idx = 0; idx < 4; idx += 1) {
        const pubRes = await httpApp.inject({
          method: 'POST',
          url: '/api/v1/events',
          headers: { authorization: pubExemptToken },
          payload: {
            title: `Pub Exento #${idx + 1}`,
            description: 'Usuario con capacidad PUBLICADOR no tiene tope RN-018',
            category: 'ACADEMICO',
            buildingId: buildingB.id,
            specificLocation: `Salón Pub-${idx}`,
            startTime: new Date(baseStart.getTime() + (15 + idx) * 86_400_000).toISOString(),
            endTime: new Date(baseEnd.getTime() + (15 + idx) * 86_400_000).toISOString(),
          },
        });
        expect(pubRes.statusCode).toBe(201);
        expect(pubRes.json().status).toBe('PUBLICADO');
      }

      // ---- H-3: Fábricas Moderation y QA inicializadas solo con { prisma } escriben en Outbox transaccionalmente ----
      const h3PubEvent = await appPrisma.event.create({
        data: {
          title: 'Evento H3 Defaults PG16',
          description: 'Verifica fábrica QA con { prisma }',
          category: 'ACADEMICO',
          organizerId: orgSpaceId,
          organizerName: 'Org Espacio H1',
          buildingId: buildingB.id,
          specificLocation: 'Salón H3-QA',
          startTime: new Date(baseStart.getTime() + 20 * 86_400_000),
          endTime: new Date(baseEnd.getTime() + 20 * 86_400_000),
          originalEndTime: new Date(baseEnd.getTime() + 20 * 86_400_000),
          status: 'PUBLICADO',
          stateVersion: 1,
        },
      });
      const askerTokenH3 = signToken(h3DefaultsApp, askerId, [], 'ESTUDIANTE');
      const qaAskDefaultRes = await h3DefaultsApp.inject({
        method: 'POST',
        url: `/api/v1/qa/events/${h3PubEvent.id}/questions`,
        headers: { authorization: askerTokenH3 },
        payload: { question: '¿Se habilita certificado de asistencia en línea?' },
      });
      expect(qaAskDefaultRes.statusCode).toBe(201);
      expect(
        await appPrisma.notificationOutbox.count({
          where: { recipientId: orgSpaceId, eventType: 'QA_NEW_QUESTION' },
        }),
      ).toBeGreaterThanOrEqual(1);

      const h3ModProposal = await appPrisma.event.create({
        data: {
          title: 'Propuesta H3 Moderation Default',
          description: 'Verifica fábrica Moderation con { prisma }',
          category: 'CULTURAL',
          organizerId: orgSpaceId,
          organizerName: 'Org Espacio H1',
          buildingId: buildingB.id,
          specificLocation: 'Salón H3-MOD',
          startTime: new Date(baseStart.getTime() + 21 * 86_400_000),
          endTime: new Date(baseEnd.getTime() + 21 * 86_400_000),
          originalEndTime: new Date(baseEnd.getTime() + 21 * 86_400_000),
          status: 'PENDIENTE_APROBACION',
          stateVersion: 1,
        },
      });
      const approverTokenH3 = signToken(h3DefaultsApp, approverId, ['APROBADOR'], 'MODERADOR');
      const modRejDefaultRes = await h3DefaultsApp.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${h3ModProposal.id}/reject`,
        headers: { authorization: approverTokenH3 },
        payload: { reason: 'Rechazo de prueba para verificar Outbox por defecto.' },
      });
      expect(modRejDefaultRes.statusCode).toBe(200);
      expect(
        await appPrisma.notificationOutbox.count({
          where: {
            recipientId: orgSpaceId,
            eventType: 'EVENT_REJECTED',
            idempotencyKey: { endsWith: `${h3ModProposal.id}:${orgSpaceId}:sv2` },
          },
        }),
      ).toBe(1);

      // H-3: createAdminPermissionsModule & createUsersModule con { prisma } ejecutan UoW + INotificationUserLifecyclePort/Outbox
      const adminH3Token = signToken(h3DefaultsApp, adminH3Id, ['ADMINISTRADOR'], 'ADMIN');
      const h3ExportRes = await h3DefaultsApp.inject({
        method: 'GET',
        url: `/api/v1/admin/users/${orgSpaceId}/data-export?ticketReference=H3-DEFAULT-1`,
        headers: { authorization: adminH3Token },
      });
      expect(h3ExportRes.statusCode).toBe(200);
      expect(Array.isArray(h3ExportRes.json().notifications)).toBe(true);
      expect(
        await appPrisma.inAppNotification.count({
          where: { userId: orgSpaceId },
        }),
      ).toBeGreaterThanOrEqual(2);
      expect(h3ExportRes.json().notifications.length).toBeGreaterThanOrEqual(2);
    } finally {
      await h3DefaultsApp.close().catch(() => undefined);
      await httpApp.close().catch(() => undefined);
    }
  }, 60_000);

  it('PR-3.4: valida worker in-process multi-réplica en PgBouncer (:6432), heartbeat fenciado, fail-closed, reloj PG, fencing estricto, ARCO y shutdown ordenado', async () => {
    const appUrl = harness.databaseUrl;
    const baseCfg = {
      nodeEnv: 'test' as const,
      port: 0,
      databaseUrl: appUrl,
      jwtSecret: 'pgbouncer_pr34_jwt_secret_1234567890',
      qrHmacSecret: 'pgbouncer_pr34_qr_secret_1234567890',
      corsOrigin: true,
      emailFrom: 'ECI <no-reply@ecimycampus.dev>',
      allowLocalLogin: true,
      allowLocalRegistration: true,
    };

    const httpApp = await buildApp(baseCfg, (logger) => buildContainer(baseCfg, logger));
    await httpApp.ready();

    try {
      // 0. Preparar usuarios en PostgreSQL real
      const adminId = randomUUID();
      const userMainId = randomUUID();
      const userArcoRaceId = randomUUID();
      const userArcoSweepId = randomUUID();
      const userArcoHbId = randomUUID();
      await appPrisma.user.createMany({
        data: [
          { id: adminId, email: `${adminId}@escuelaing.edu.co`, role: 'ADMIN', affiliation: 'PERSONAL', isEmailVerified: true },
          { id: userMainId, email: `${userMainId}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
          { id: userArcoRaceId, email: `${userArcoRaceId}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
          { id: userArcoSweepId, email: `${userArcoSweepId}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
          { id: userArcoHbId, email: `${userArcoHbId}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
        ],
      });
      await appPrisma.userProfile.createMany({
        data: [
          { userId: adminId, fullName: 'Admin PR34', habeasDataAcceptedAt: new Date() },
          { userId: userMainId, fullName: 'Usuario Main PR34', habeasDataAcceptedAt: new Date() },
          { userId: userArcoRaceId, fullName: 'Usuario Arco Race', habeasDataAcceptedAt: new Date() },
          { userId: userArcoSweepId, fullName: 'Usuario Arco Sweep', habeasDataAcceptedAt: new Date() },
          { userId: userArcoHbId, fullName: 'Usuario Arco HB', habeasDataAcceptedAt: new Date() },
        ],
      });
      await appPrisma.userCapability.create({ data: { userId: adminId, capability: 'ADMINISTRADOR' } });

      const adminToken = `Bearer ${httpApp.jwt.sign({
        id: adminId,
        email: `${adminId}@escuelaing.edu.co`,
        fullName: 'Admin PR34',
        role: 'ADMIN',
        permissions: ['ADMINISTRADOR'],
        tokenVersion: 0,
      })}`;

      // Aísla la bandeja outbox respecto a las pruebas previas del mismo harness compartido.
      await appPrisma.notificationOutbox.deleteMany({});

      // 1. Multi-réplica concurrente con 2 InProcessWorkerScheduler reales en PgBouncer (:6432) y reloj autoritativo PG (sin clockOverride)
      const batch25Ids: string[] = [];
      for (let i = 0; i < 25; i++) {
        const created = await appPrisma.notificationOutbox.create({
          data: {
            recipientId: userMainId,
            eventType: 'EVENT_APPROVED',
            idempotencyKey: `mc:v1:PR34:multi:${randomUUID()}`,
            channel: 'EMAIL',
            destination: `${userMainId}@mail.escuelaing.edu.co`,
            subject: `Multi ${i}`,
            content: `Body ${i}`,
            payload: { type: 'INFO' },
            status: 'PENDIENTE',
          },
        });
        batch25Ids.push(created.id);
      }

      const deliveredByReplica: Array<{ id: string; replica: string }> = [];
      let lockFreeDuringHttpVerified = false;
      const repoRep1 = new PrismaNotificationRepository(appPrisma, { workerId: 'pgb-replica-1' });
      const repoRep2 = new PrismaNotificationRepository(appPrisma, { workerId: 'pgb-replica-2' });

      const makeReplicaSender = (replicaName: string) => ({
        send: async (_to: string, _s: string, _b: string, ctx?: OutboxSendContext) => {
          if (!lockFreeDuringHttpVerified && ctx?.outboxId) {
            // Confirmar 0 locks y 0 TX abiertas en PostgreSQL durante I/O HTTP
            const nowaitRows = await appPrisma.$transaction((tx) =>
              tx.$queryRaw<Array<{ id: string }>>`
                SELECT "id" FROM events_schema.notification_outbox
                WHERE "id" = ${ctx.outboxId}
                FOR UPDATE NOWAIT
              `,
            );
            expect(nowaitRows).toHaveLength(1);
            lockFreeDuringHttpVerified = true;
          }
          deliveredByReplica.push({ id: ctx?.outboxId ?? '', replica: replicaName });
        },
      });

      const schedRep1 = new InProcessWorkerScheduler(
        new OutboxProcessorService(repoRep1, makeReplicaSender('r1'), {
          workerId: 'pgb-replica-1',
          concurrency: 4,
          retryPolicy: new OutboxRetryPolicy({ random: () => 0 }),
        }),
        { initialDelayMs: 10, pollIntervalMs: 30, busyPollDelayMs: 10, batchSize: 10, concurrency: 4 },
      );
      const schedRep2 = new InProcessWorkerScheduler(
        new OutboxProcessorService(repoRep2, makeReplicaSender('r2'), {
          workerId: 'pgb-replica-2',
          concurrency: 4,
          retryPolicy: new OutboxRetryPolicy({ random: () => 0 }),
        }),
        { initialDelayMs: 10, pollIntervalMs: 30, busyPollDelayMs: 10, batchSize: 10, concurrency: 4 },
      );

      schedRep1.start();
      schedRep2.start();
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const sentCount = await appPrisma.notificationOutbox.count({
          where: { id: { in: batch25Ids }, status: 'ENVIADO' },
        });
        if (sentCount === 25) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await Promise.all([schedRep1.stop(), schedRep2.stop()]);

      expect(lockFreeDuringHttpVerified).toBe(true);
      expect(deliveredByReplica).toHaveLength(25);
      expect(new Set(deliveredByReplica.map((d) => d.id)).size).toBe(25);
      const finalBatchRows = await appPrisma.notificationOutbox.findMany({
        where: { id: { in: batch25Ids } },
      });
      expect(finalBatchRows.every((r) => r.status === 'ENVIADO' && r.processedAt !== null && r.lockedBy === null)).toBe(true);

      // 2. Fencing estricto: rechaza lockedBy NULL o diferente, claimToken ausente/incorrecto y lease expirado (locked_until <= pg_now)
      const nullLockRow = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: userMainId,
          destination: `${userMainId}@mail.escuelaing.edu.co`,
          subject: 'Strict Fence Test',
          content: 'Check lockedBy NOT NULL',
          status: 'EN_PROCESO',
          lockedBy: null,
          claimToken: 'orphan-token',
          lockedUntil: new Date(Date.now() + 30_000),
        },
      });
      expect(await repoRep1.markOutboxProcessed(nullLockRow.id, 'orphan-token')).toBe(false);
      expect(await repoRep1.markOutboxFailed(nullLockRow.id, 'err', { claimToken: 'orphan-token' })).toBe(false);
      expect(await repoRep1.claimOutboxMessageForDelivery(nullLockRow.id, 'orphan-token')).toBeNull();
      await appPrisma.notificationOutbox.delete({ where: { id: nullLockRow.id } });

      // Comprobación explícita de expiración de lease en markOutboxProcessed / markOutboxFailed (usando reloj PG autoritativo sin sweeper previo)
      const activeFenceRow = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: userMainId,
          destination: `${userMainId}@mail.escuelaing.edu.co`,
          subject: 'Active Lease Fence',
          content: 'Should pass while lockedUntil > pg_now',
          status: 'PENDIENTE',
        },
      });
      const expiredFenceRow = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: userMainId,
          destination: `${userMainId}@mail.escuelaing.edu.co`,
          subject: 'Expired Lease Fence',
          content: 'Should reject once lockedUntil <= pg_now',
          status: 'PENDIENTE',
        },
      });
      const claimedFenceBatch = await repoRep1.findPendingOutboxMessages(10);
      const activeClaimed = claimedFenceBatch.find((m) => m.id === activeFenceRow.id)!;
      const expiredClaimed = claimedFenceBatch.find((m) => m.id === expiredFenceRow.id)!;
      // Lease vigente -> token incorrecto y worker ajeno rechazan, lease/token/worker válidos aceptan
      expect(await repoRep1.markOutboxProcessed(activeFenceRow.id, 'wrong-token')).toBe(false);
      expect(await repoRep2.markOutboxProcessed(activeFenceRow.id, activeClaimed.claimToken!)).toBe(false);
      expect(await repoRep1.markOutboxProcessed(activeFenceRow.id, activeClaimed.claimToken!)).toBe(true);

      // Forzar vencimiento exacto respecto al reloj de PostgreSQL sin correr el sweeper todavía
      await appPrisma.$executeRaw`
        UPDATE events_schema.notification_outbox
        SET "locked_until" = (NOW() AT TIME ZONE 'UTC')::timestamp(3) - INTERVAL '1 second'
        WHERE "id" = ${expiredFenceRow.id}
      `;
      expect(await repoRep1.markOutboxProcessed(expiredFenceRow.id, expiredClaimed.claimToken!)).toBe(false);
      expect(
        await repoRep1.markOutboxFailed(expiredFenceRow.id, 'Expired lease failure', {
          claimToken: expiredClaimed.claimToken!,
          delayMs: 60_000,
        }),
      ).toBe(false);
      const stillExpiredInProcess = await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: expiredFenceRow.id } });
      expect(stillExpiredInProcess).toMatchObject({ status: 'EN_PROCESO', retryCount: 0, claimToken: expiredClaimed.claimToken });

      // Concurrencia con sweeper: sweeper recupera expiredFenceRow -> intento antiguo sigue rechazado sin sobrescribir
      const sweptExpiredFence = await repoRep2.recoverExpiredOutboxLeases({ limit: 10, retryPolicy: new OutboxRetryPolicy({ random: () => 0 }) });
      expect(sweptExpiredFence.map((r) => r.id)).toContain(expiredFenceRow.id);
      expect(await repoRep1.markOutboxProcessed(expiredFenceRow.id, expiredClaimed.claimToken!)).toBe(false);
      const recoveredExpiredRow = await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: expiredFenceRow.id } });
      expect(recoveredExpiredRow).toMatchObject({ status: 'PENDIENTE', retryCount: 1, lockedBy: null, claimToken: null });
      await appPrisma.notificationOutbox.deleteMany({ where: { id: { in: [activeFenceRow.id, expiredFenceRow.id] } } });

      // 3. Sweeper con cálculo individual por retryCount (0..4) + conservación de lease vigente/ENVIADO/FALLIDO + 2 sweepers concurrentes
      let vClockMs = Date.now();
      const clockPolicy = new OutboxRetryPolicy({ random: () => 0 });
      const repoClockA = new PrismaNotificationRepository(appPrisma, {
        workerId: 'pgb-clock-a',
        leaseDurationMs: 30_000,
        clock: () => new Date(vClockMs),
      });
      const repoClockB = new PrismaNotificationRepository(appPrisma, {
        workerId: 'pgb-clock-b',
        leaseDurationMs: 30_000,
        clock: () => new Date(vClockMs),
      });

      const mixedIds: string[] = [];
      for (const retryCount of [0, 1, 2, 3, 4]) {
        const row = await appPrisma.notificationOutbox.create({
          data: {
            recipientId: userMainId,
            destination: `${userMainId}@mail.escuelaing.edu.co`,
            subject: `Mixed retry ${retryCount}`,
            content: 'Sweeper per-row test',
            status: 'EN_PROCESO',
            retryCount,
            maxRetries: 5,
            lockedBy: 'crashed-pod',
            claimToken: `tok-${retryCount}`,
            lockedUntil: new Date(vClockMs - 1_000),
          },
        });
        mixedIds.push(row.id);
      }
      const activeUntouched = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: userMainId,
          destination: `${userMainId}@mail.escuelaing.edu.co`,
          subject: 'Active lease',
          content: 'Must stay untouched',
          status: 'EN_PROCESO',
          retryCount: 0,
          lockedBy: 'healthy-pod',
          claimToken: 'active-tok',
          lockedUntil: new Date(vClockMs + 25_000),
        },
      });
      const sentUntouched = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: userMainId,
          destination: `${userMainId}@mail.escuelaing.edu.co`,
          subject: 'Sent untouched',
          content: 'Done',
          status: 'ENVIADO',
          processedAt: new Date(vClockMs - 5_000),
        },
      });

      const [sweep1, sweep2] = await Promise.all([
        repoClockA.recoverExpiredOutboxLeases({ limit: 20, retryPolicy: clockPolicy }),
        repoClockB.recoverExpiredOutboxLeases({ limit: 20, retryPolicy: clockPolicy }),
      ]);
      const allRecovered = [...sweep1, ...sweep2];
      expect(new Set(allRecovered.map((r) => r.id)).size).toBe(5);

      const expectedDelays = [60_000, 120_000, 240_000, 480_000];
      for (let i = 0; i < 4; i++) {
        const row = await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: mixedIds[i] } });
        expect(row.status).toBe('PENDIENTE');
        expect(row.retryCount).toBe(i + 1);
        expect(row.nextRetryAt?.getTime()).toBe(vClockMs + expectedDelays[i]);
        expect(row.lockedBy).toBeNull();
        expect(row.claimToken).toBeNull();
      }
      const exhaustedRow = await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: mixedIds[4] } });
      expect(exhaustedRow).toMatchObject({ status: 'FALLIDO', retryCount: 5, nextRetryAt: null, lockedBy: null, claimToken: null });
      expect((await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: activeUntouched.id } })).claimToken).toBe('active-tok');
      expect((await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: sentUntouched.id } })).status).toBe('ENVIADO');

      // Limpieza de mixedIds pendientes antes de los siguientes escenarios
      await appPrisma.notificationOutbox.deleteMany({
        where: { id: { in: [...mixedIds, activeUntouched.id, sentUntouched.id] } },
      });

      // 4. Lote lento (> 30s) protegido por Heartbeat fenciado vs Sweeper de Replica 2 + imposibilidad de renovar lease perdido
      const slowIds: string[] = [];
      for (let i = 0; i < 6; i++) {
        const row = await appPrisma.notificationOutbox.create({
          data: {
            recipientId: userMainId,
            destination: `${userMainId}@mail.escuelaing.edu.co`,
            subject: `Slow batch ${i}`,
            content: 'Heartbeat protection test',
            status: 'PENDIENTE',
          },
        });
        slowIds.push(row.id);
      }

      const slowDelivered: string[] = [];
      const slowBatchSent = await (async () => {
        const claimed = await repoClockA.findPendingOutboxMessages(10);
        expect(claimed).toHaveLength(6);
        const remaining = new Map(claimed.map((m) => [m.id, m.claimToken!]));

        for (const msg of claimed) {
          vClockMs += 8_000;
          // Cada ~8s simula tick de heartbeat antes del vencimiento + intento agresivo del sweeper en Replica 2
          const renewed = await repoClockA.renewOutboxLeases(
            [...remaining.entries()].map(([id, claimToken]) => ({ id, claimToken })),
          );
          expect(renewed).toHaveLength(remaining.size);
          expect(await repoClockB.recoverExpiredOutboxLeases({ retryPolicy: clockPolicy })).toEqual([]);
          expect(await repoClockB.findPendingOutboxMessages(10)).toEqual([]);

          const verified = await repoClockA.claimOutboxMessageForDelivery(msg.id, msg.claimToken!);
          expect(verified).not.toBeNull();
          slowDelivered.push(msg.id);
          expect(await repoClockA.markOutboxProcessed(msg.id, msg.claimToken!)).toBe(true);
          remaining.delete(msg.id);
        }
        return slowDelivered.length;
      })();

      expect(slowBatchSent).toBe(6);
      const slowRowsAfter = await appPrisma.notificationOutbox.findMany({ where: { id: { in: slowIds } } });
      expect(slowRowsAfter.every((r) => r.status === 'ENVIADO' && r.retryCount === 0)).toBe(true);

      // Si Worker A se congela > 30s sin heartbeat, NO puede renovar ni reclamar lease ya expirado (ni antes ni después del sweeper)
      const freezeRow = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: userMainId,
          destination: `${userMainId}@mail.escuelaing.edu.co`,
          subject: 'Freeze test',
          content: 'Lease lost test',
          status: 'PENDIENTE',
        },
      });
      const freezeClaimed = await repoClockA.findPendingOutboxMessages(10);
      expect(freezeClaimed).toHaveLength(1);
      vClockMs += 31_000;
      expect(await repoClockA.renewOutboxLeases([{ id: freezeRow.id, claimToken: freezeClaimed[0].claimToken! }])).toEqual([]);
      expect(await repoClockA.claimOutboxMessageForDelivery(freezeRow.id, freezeClaimed[0].claimToken!)).toBeNull();
      expect(await repoClockB.recoverExpiredOutboxLeases({ retryPolicy: clockPolicy })).toHaveLength(1);
      expect(await repoClockA.renewOutboxLeases([{ id: freezeRow.id, claimToken: freezeClaimed[0].claimToken! }])).toEqual([]);
      await appPrisma.notificationOutbox.delete({ where: { id: freezeRow.id } });

      // 5. Fail-closed heartbeat real sobre PostgreSQL: error en renewOutboxLeases corta ítems en cola y protege HTTP en curso
      const fcIds: string[] = [];
      for (let i = 0; i < 4; i++) {
        const row = await appPrisma.notificationOutbox.create({
          data: {
            recipientId: userMainId,
            destination: `${userMainId}@mail.escuelaing.edu.co`,
            subject: `Fail-closed ${i}`,
            content: 'Abort queued on hb failure',
            status: 'PENDIENTE',
          },
        });
        fcIds.push(row.id);
      }

      const failClosedProxyRepo = new Proxy(repoClockA, {
        get(target, prop, receiver) {
          if (prop === 'renewOutboxLeases') {
            return async () => {
              throw new Error('Simulated PgBouncer disconnect during heartbeat');
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      let fcStartedCount = 0;
      let signalTwoStarted!: () => void;
      const twoStarted = new Promise<void>((r) => {
        signalTwoStarted = r;
      });
      let releaseTwo!: () => void;
      const waitTwo = new Promise<void>((r) => {
        releaseTwo = r;
      });
      const fcDispatched: string[] = [];

      const fcProcessor = new OutboxProcessorService(
        failClosedProxyRepo,
        {
          send: async (_t, _s, _b, ctx?: OutboxSendContext) => {
            fcDispatched.push(ctx?.outboxId ?? '');
            fcStartedCount++;
            if (fcStartedCount === 2) signalTwoStarted();
            await waitTwo;
          },
        },
        { workerId: repoClockA.getWorkerId(), concurrency: 2, heartbeatIntervalMs: 15, retryPolicy: clockPolicy },
      );

      const fcPromise = fcProcessor.runCycle(10);
      await twoStarted;
      await new Promise((r) => setTimeout(r, 45));
      releaseTwo();
      const fcRes = await fcPromise;

      expect(fcRes.abortedByHeartbeat).toBe(true);
      expect(fcRes.processed).toBe(2);
      expect(fcDispatched).toHaveLength(2);
      const remainingFc = await appPrisma.notificationOutbox.findMany({
        where: { id: { in: fcIds.filter((id) => !fcDispatched.includes(id)) } },
      });
      expect(remainingFc).toHaveLength(2);
      expect(remainingFc.every((r) => r.status === 'EN_PROCESO')).toBe(true);

      vClockMs += 31_000;
      const sweptFc = await repoClockB.recoverExpiredOutboxLeases({ retryPolicy: clockPolicy });
      expect(sweptFc.map((r) => r.id).sort()).toEqual(remainingFc.map((r) => r.id).sort());
      await appPrisma.notificationOutbox.deleteMany({ where: { id: { in: fcIds } } });

      // 6. Carreras ARCO reales bajo PG16 + PgBouncer:
      // 6a. Sweeper concurrente con DELETE /anonymize -> nunca reactiva ni filtra PII
      const arcoSweepRow = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: userArcoSweepId,
          destination: `${userArcoSweepId}@mail.escuelaing.edu.co`,
          subject: 'Arco Sweep Race',
          content: 'Confidencial Sweep',
          status: 'EN_PROCESO',
          lockedBy: 'dead-pod',
          claimToken: 'dead-tok',
          lockedUntil: new Date(vClockMs - 10_000),
        },
      });
      const [anonSweepRes] = await Promise.all([
        httpApp.inject({
          method: 'DELETE',
          url: `/api/v1/admin/users/${userArcoSweepId}/anonymize`,
          headers: { authorization: adminToken },
          payload: { requestReference: 'ARCO-SWP-34', reason: 'Concurrencia sweeper ARCO PG16.' },
        }),
        repoClockB.recoverExpiredOutboxLeases({ retryPolicy: clockPolicy }),
      ]);
      expect(anonSweepRes.statusCode).toBe(200);
      const postAnonSweep = await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: arcoSweepRow.id } });
      expect(postAnonSweep).toMatchObject({
        status: 'FALLIDO',
        destination: null,
        lockedBy: null,
        lockedUntil: null,
        claimToken: null,
      });
      expect(await repoClockB.recoverExpiredOutboxLeases({ retryPolicy: clockPolicy })).toEqual([]);
      expect(await repoClockB.findPendingOutboxMessages(10)).toEqual([]);

      // 6b. Heartbeat detecta anonimización concurrente del 2do ítem y corta el envío
      const aliveHbRow = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: userMainId,
          destination: `${userMainId}@mail.escuelaing.edu.co`,
          subject: 'Alive HB',
          content: 'Keep alive',
          status: 'PENDIENTE',
        },
      });
      const anonHbRow = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: userArcoHbId,
          destination: `${userArcoHbId}@mail.escuelaing.edu.co`,
          subject: 'Anon HB',
          content: 'Must drop',
          status: 'PENDIENTE',
        },
      });
      const hbClaimed = await repoClockA.findPendingOutboxMessages(10);
      expect(hbClaimed.map((m) => m.id).sort()).toEqual([aliveHbRow.id, anonHbRow.id].sort());
      const anonHbRes = await httpApp.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${userArcoHbId}/anonymize`,
        headers: { authorization: adminToken },
        payload: { requestReference: 'ARCO-HB-34', reason: 'Concurrencia heartbeat ARCO PG16.' },
      });
      expect(anonHbRes.statusCode).toBe(200);
      const renewedAfterArco = await repoClockA.renewOutboxLeases(
        hbClaimed.map((m) => ({ id: m.id, claimToken: m.claimToken! })),
      );
      expect(renewedAfterArco).toEqual([aliveHbRow.id]);
      expect(await repoClockA.claimOutboxMessageForDelivery(anonHbRow.id, hbClaimed.find((m) => m.id === anonHbRow.id)!.claimToken!)).toBeNull();
      expect(await repoClockA.markOutboxProcessed(aliveHbRow.id, hbClaimed.find((m) => m.id === aliveHbRow.id)!.claimToken!)).toBe(true);

      // 6c. Anonimización post-claim / durante envío HTTP (200 OK y error 500): inmutabilidad de FALLIDO y 0 sobrescrituras
      const raceOkRow = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: userArcoRaceId,
          destination: `${userArcoRaceId}@mail.escuelaing.edu.co`,
          subject: 'Post-claim HTTP Race',
          content: 'Confidencial HTTP Race',
          status: 'PENDIENTE',
        },
      });
      const raceClaimed = await repoClockA.findPendingOutboxMessages(10);
      expect(raceClaimed.map((m) => m.id)).toEqual([raceOkRow.id]);
      const verifiedBeforeHttp = await repoClockA.claimOutboxMessageForDelivery(raceOkRow.id, raceClaimed[0].claimToken!);
      expect(verifiedBeforeHttp).not.toBeNull();

      // Justo antes/durante el HTTP send se ejecuta ARCO
      const anonHttpRes = await httpApp.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${userArcoRaceId}/anonymize`,
        headers: { authorization: adminToken },
        payload: { requestReference: 'ARCO-HTTP-34', reason: 'Concurrencia post-claim HTTP ARCO PG16.' },
      });
      expect(anonHttpRes.statusCode).toBe(200);

      // Cierre HTTP exitoso (200 OK) o fallo transitorio (500) rechazados por PostgreSQL
      expect(await repoClockA.markOutboxProcessed(raceOkRow.id, raceClaimed[0].claimToken!)).toBe(false);
      expect(
        await repoClockA.markOutboxFailed(raceOkRow.id, 'Late 500', {
          claimToken: raceClaimed[0].claimToken!,
          delayMs: 60_000,
        }),
      ).toBe(false);
      const postRaceHttp = await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: raceOkRow.id } });
      expect(postRaceHttp).toMatchObject({
        status: 'FALLIDO',
        destination: null,
        lockedBy: null,
        lockedUntil: null,
        claimToken: null,
      });
      expect(await repoClockB.recoverExpiredOutboxLeases({ retryPolicy: clockPolicy })).toEqual([]);
      expect(await repoClockB.findPendingOutboxMessages(10)).toEqual([]);

      // 7. Apagado ordenado vía buildApp().close() deteniendo nuevos envíos en cola sin abortar HTTP en vuelo ni desconectar Prisma antes de persistir
      await appPrisma.notificationOutbox.deleteMany({
        where: { id: { in: [...batch25Ids, ...slowIds, aliveHbRow.id, anonHbRow.id, arcoSweepRow.id, raceOkRow.id] } },
      });
      const closeQueueIds: string[] = [];
      for (let i = 0; i < 4; i++) {
        const msg = await appPrisma.notificationOutbox.create({
          data: {
            recipientId: userMainId,
            destination: `${userMainId}@mail.escuelaing.edu.co`,
            subject: `Shutdown Order PG16 ${i}`,
            content: 'Verify stop blocks queue but drains in-flight before disconnect',
            status: 'PENDIENTE',
          },
        });
        closeQueueIds.push(msg.id);
      }

      const orderTrace: string[] = [];
      const closeSentIds: string[] = [];
      let closeHttpSignalAborted = false;
      const closeRepo = new PrismaNotificationRepository(appPrisma, { workerId: 'pgb-shutdown-order' });

      let sigInFlightTwo!: () => void;
      const inFlightTwoReached = new Promise<void>((r) => {
        sigInFlightTwo = r;
      });
      let relHttpDone!: () => void;
      const httpDoneWait = new Promise<void>((r) => {
        relHttpDone = r;
      });
      let relDbDone!: () => void;
      const dbDoneWait = new Promise<void>((r) => {
        relDbDone = r;
      });

      const wrappedCloseRepo = new Proxy(closeRepo, {
        get(target, prop, receiver) {
          if (prop === 'markOutboxProcessed') {
            return async (id: string, token?: string, wId?: string) => {
              orderTrace.push(`pg_update_start:${id}`);
              await dbDoneWait;
              const ok = await target.markOutboxProcessed(id, token, wId);
              orderTrace.push(`pg_update_done:${id}`);
              return ok;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const closeScheduler = new InProcessWorkerScheduler(
        new OutboxProcessorService(
          wrappedCloseRepo,
          {
            send: async (_to, _s, _b, ctx?: OutboxSendContext) => {
              const id = ctx?.outboxId ?? '';
              closeSentIds.push(id);
              ctx?.signal.addEventListener('abort', () => {
                closeHttpSignalAborted = true;
              });
              if (closeSentIds.length === 2) {
                sigInFlightTwo();
              }
              await httpDoneWait;
            },
          },
          { workerId: 'pgb-shutdown-order', concurrency: 2 },
        ),
        { initialDelayMs: 5, pollIntervalMs: 50, batchSize: 10, concurrency: 2, shutdownDrainTimeoutMs: 5_000 },
      );

      const lifecycleApp = await buildApp(baseCfg, () => ({
        modules: [],
        backgroundWorker: closeScheduler,
        dispose: async () => {
          orderTrace.push('prisma_disconnect');
        },
      }));
      await lifecycleApp.ready();
      await inFlightTwoReached;

      const closingPromise = lifecycleApp.close();
      await new Promise((r) => setTimeout(r, 30));
      expect(closeHttpSignalAborted).toBe(false);
      expect(orderTrace).not.toContain('prisma_disconnect');

      // Permite completar HTTP en curso (2 ítems) y luego la persistencia PG antes de desconectar Prisma.
      relHttpDone();
      await new Promise((r) => setTimeout(r, 30));
      expect(orderTrace).not.toContain('prisma_disconnect');
      relDbDone();
      await closingPromise;

      expect(closeHttpSignalAborted).toBe(false);
      expect(closeSentIds).toHaveLength(2);
      expect(orderTrace[orderTrace.length - 1]).toBe('prisma_disconnect');
      for (const sentId of closeSentIds) {
        expect(orderTrace.indexOf('prisma_disconnect')).toBeGreaterThan(orderTrace.indexOf(`pg_update_done:${sentId}`));
      }
      const queuedAfterStop = closeQueueIds.filter((id) => !closeSentIds.includes(id));
      expect(queuedAfterStop).toHaveLength(2);
      const sentDbRows = await appPrisma.notificationOutbox.findMany({ where: { id: { in: closeSentIds } } });
      const queuedDbRows = await appPrisma.notificationOutbox.findMany({ where: { id: { in: queuedAfterStop } } });
      expect(sentDbRows.every((r) => r.status === 'ENVIADO')).toBe(true);
      expect(queuedDbRows.every((r) => r.status === 'EN_PROCESO')).toBe(true);
    } finally {
      await httpApp.close().catch(() => undefined);
    }
  }, 60_000);

  it('PR-3.5: integra ResendOutboxEmailSender multi-réplica con Mailpit real, CI-06/D-11 America/Bogota, AbortSignal, Idempotency-Key y 4xx/429/5xx', async () => {
    let bridgeClockMs = Date.now();
    const mailpit: MailpitHarness = await startMailpitHarness({
      expectedApiKey: 're_mailpit_test_key',
      clock: () => bridgeClockMs,
    });
    const appUrl = harness.databaseUrl;
    const baseCfg = {
      nodeEnv: 'test' as const,
      port: 0,
      databaseUrl: appUrl,
      jwtSecret: 'pgbouncer_pr35_jwt_secret_1234567890',
      qrHmacSecret: 'pgbouncer_pr35_qr_secret_1234567890',
      corsOrigin: true,
      emailFrom: 'ECI MyCampus <no-reply@mycampus.escuelaing.edu.co>',
      allowLocalLogin: true,
      allowLocalRegistration: true,
    };

    const httpApp = await buildApp(baseCfg, (logger) => buildContainer(baseCfg, logger));
    await httpApp.ready();

    try {
      await appPrisma.notificationOutbox.deleteMany({});
      await appPrisma.inAppNotification.deleteMany({});

      const publisherId = randomUUID();
      const plainOrganizerId = randomUUID();
      const approverId = randomUUID();
      const attendeeOnId = randomUUID();
      const attendeeOffId = randomUUID();

      const publisherEmail = `${publisherId}@escuelaing.edu.co`;
      const plainOrganizerEmail = `${plainOrganizerId}@escuelaing.edu.co`;
      const approverEmail = `${approverId}@escuelaing.edu.co`;
      const attendeeOnEmail = `${attendeeOnId}@mail.escuelaing.edu.co`;
      const attendeeOffEmail = `${attendeeOffId}@mail.escuelaing.edu.co`;

      await appPrisma.user.createMany({
        data: [
          { id: publisherId, email: publisherEmail, role: 'DOCENTE', affiliation: 'PERSONAL', isEmailVerified: true },
          { id: plainOrganizerId, email: plainOrganizerEmail, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
          { id: approverId, email: approverEmail, role: 'MODERADOR', affiliation: 'PERSONAL', isEmailVerified: true },
          { id: attendeeOnId, email: attendeeOnEmail, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
          { id: attendeeOffId, email: attendeeOffEmail, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
        ],
      });
      await appPrisma.userProfile.createMany({
        data: [
          { userId: publisherId, fullName: 'Publicador PR35', emailReminders: true, habeasDataAcceptedAt: new Date() },
          { userId: plainOrganizerId, fullName: 'Organizador D03 PR35', emailReminders: true, habeasDataAcceptedAt: new Date() },
          { userId: approverId, fullName: 'Aprobador PR35', emailReminders: true, habeasDataAcceptedAt: new Date() },
          { userId: attendeeOnId, fullName: 'Asistente Reminders ON', emailReminders: true, habeasDataAcceptedAt: new Date() },
          { userId: attendeeOffId, fullName: 'Asistente Reminders OFF', emailReminders: false, habeasDataAcceptedAt: new Date() },
        ],
      });
      await appPrisma.userCapability.createMany({
        data: [
          { userId: publisherId, capability: 'PUBLICADOR' },
          { userId: approverId, capability: 'APROBADOR' },
        ],
      });

      const bld1 = await appPrisma.building.create({
        data: { code: `M35A-${randomUUID().slice(0, 6)}`, name: 'Edificio Mailpit A', universityId: 'ECI' },
      });
      const bld2 = await appPrisma.building.create({
        data: { code: `M35B-${randomUUID().slice(0, 6)}`, name: 'Edificio Mailpit B', universityId: 'ECI' },
      });

      const signUser = (id: string, email: string, fullName: string, role: string, permissions: string[]) =>
        `Bearer ${httpApp.jwt.sign({ id, email, fullName, role, permissions, tokenVersion: 0 })}`;

      const publisherToken = signUser(publisherId, publisherEmail, 'Publicador PR35', 'DOCENTE', ['PUBLICADOR']);
      const plainOrganizerToken = signUser(plainOrganizerId, plainOrganizerEmail, 'Organizador D03 PR35', 'ESTUDIANTE', []);
      const approverToken = signUser(approverId, approverEmail, 'Aprobador PR35', 'MODERADOR', ['APROBADOR']);
      const attendeeOnToken = signUser(attendeeOnId, attendeeOnEmail, 'Asistente Reminders ON', 'ESTUDIANTE', []);
      const attendeeOffToken = signUser(attendeeOffId, attendeeOffEmail, 'Asistente Reminders OFF', 'ESTUDIANTE', []);

      // 1. Flujo HTTP completo: creación directa, inscripciones (con emailReminders=true y false),
      //    reubicación directa CI-06 y cancelación D-11 con motivo obligatorio.
      const startIso1 = '2032-05-10T18:30:00.000Z'; // 10/05/2032, 1:30 p. m. (America/Bogota)
      const endIso1 = '2032-05-10T20:00:00.000Z'; // 10/05/2032, 3:00 p. m. (America/Bogota)
      const createDirectRes = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: publisherToken },
        payload: {
          title: 'Jornada Resend Mailpit Directa',
          description: 'Evento presencial para verificar entrega real en Mailpit.',
          category: 'ACADEMICO',
          buildingId: bld1.id,
          specificLocation: 'Auditorio Principal',
          startTime: startIso1,
          endTime: endIso1,
          accessType: 'REGISTRO_PREVIO',
          requiresRegistration: true,
          maxCapacity: 20,
          modality: 'PRESENCIAL',
          asDraft: false,
        },
      });
      expect(createDirectRes.statusCode).toBe(201);
      const directEventId = createDirectRes.json().id as string;

      for (const token of [attendeeOnToken, attendeeOffToken]) {
        const regRes = await httpApp.inject({
          method: 'POST',
          url: `/api/v1/registrations/events/${directEventId}`,
          headers: { authorization: token },
        });
        expect(regRes.statusCode).toBe(201);
      }

      const relocateRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/events/${directEventId}/relocate`,
        headers: { authorization: publisherToken },
        payload: { buildingId: bld2.id, specificLocation: 'Salón Magistral 302' },
      });
      expect(relocateRes.statusCode).toBe(200);

      const cancelRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/events/${directEventId}/cancel`,
        headers: { authorization: publisherToken },
        payload: { reason: 'Cierre preventivo de bloque por mantenimiento eléctrico.' },
      });
      expect(cancelRes.statusCode).toBe(200);

      // 2. Flujo D-03 diferido: organizador sin PUBLICADOR solicita cambio de espacio -> pendiente -> APROBADOR aprueba -> CI-06.
      const d03Event = await appPrisma.event.create({
        data: {
          title: 'Taller Diferido D03 Mailpit',
          description: 'Prueba de reprogramación diferida con aprobación.',
          category: 'ACADEMICO',
          organizerId: plainOrganizerId,
          organizerName: 'Organizador D03 PR35',
          buildingId: bld1.id,
          specificLocation: 'Laboratorio 101',
          startTime: new Date('2032-05-12T15:00:00.000Z'), // 10:00 a. m. Bogota
          endTime: new Date('2032-05-12T17:00:00.000Z'), // 12:00 p. m. Bogota
          originalEndTime: new Date('2032-05-12T17:00:00.000Z'),
          status: 'PUBLICADO',
          accessType: 'REGISTRO_PREVIO',
          requiresRegistration: true,
          maxCapacity: 15,
          availableCapacity: 15,
          modality: 'PRESENCIAL',
        },
      });
      const regD03Res = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/registrations/events/${d03Event.id}`,
        headers: { authorization: attendeeOffToken },
      });
      expect(regD03Res.statusCode).toBe(201);

      const newStartIso2 = '2032-05-13T23:00:00.000Z'; // 13/05/2032, 6:00 p. m. (America/Bogota)
      const newEndIso2 = '2032-05-14T01:00:00.000Z'; // 13/05/2032, 8:00 p. m. (America/Bogota)
      const patchD03Res = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/events/${d03Event.id}`,
        headers: { authorization: plainOrganizerToken },
        payload: {
          startTime: newStartIso2,
          endTime: newEndIso2,
          buildingId: bld2.id,
          specificLocation: 'Sala D03 Nueva',
        },
      });
      expect(patchD03Res.statusCode).toBe(200);
      expect(patchD03Res.json().status).toBe('PENDIENTE_APROBACION');

      // Mientras está PENDIENTE_APROBACION, todavía no existe EVENT_RESCHEDULED en Outbox.
      expect(
        await appPrisma.notificationOutbox.count({ where: { eventType: 'EVENT_RESCHEDULED', recipientId: attendeeOffId } }),
      ).toBe(1); // Solo el del evento directo anterior

      const approveD03Res = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/moderation/proposals/${d03Event.id}/approve`,
        headers: { authorization: approverToken },
      });
      expect(approveD03Res.statusCode).toBe(200);

      // 3. Dos réplicas InProcessWorkerScheduler reales procesando hacia Mailpit vía ResendOutboxEmailSender
      const expectedTotalOutbox = await appPrisma.notificationOutbox.count({ where: { status: 'PENDIENTE' } });
      expect(expectedTotalOutbox).toBeGreaterThanOrEqual(9);

      const senderRep1 = new ResendOutboxEmailSender('re_mailpit_test_key', baseCfg.emailFrom, {
        sendTimeoutMs: 5_000,
        baseUrl: mailpit.resendBridgeBaseUrl,
      });
      const senderRep2 = new ResendOutboxEmailSender('re_mailpit_test_key', baseCfg.emailFrom, {
        sendTimeoutMs: 5_000,
        baseUrl: mailpit.resendBridgeBaseUrl,
      });
      const rep1 = new InProcessWorkerScheduler(
        new OutboxProcessorService(
          new PrismaNotificationRepository(appPrisma, { workerId: 'mailpit-rep-1' }),
          senderRep1,
          { workerId: 'mailpit-rep-1', concurrency: 3, sendTimeoutMs: 5_000 },
        ),
        { initialDelayMs: 10, pollIntervalMs: 40, busyPollDelayMs: 10, batchSize: 10, concurrency: 3 },
      );
      const rep2 = new InProcessWorkerScheduler(
        new OutboxProcessorService(
          new PrismaNotificationRepository(appPrisma, { workerId: 'mailpit-rep-2' }),
          senderRep2,
          { workerId: 'mailpit-rep-2', concurrency: 3, sendTimeoutMs: 5_000 },
        ),
        { initialDelayMs: 10, pollIntervalMs: 40, busyPollDelayMs: 10, batchSize: 10, concurrency: 3 },
      );

      rep1.start();
      rep2.start();
      const drainDeadline = Date.now() + 20_000;
      while (Date.now() < drainDeadline) {
        const remaining = await appPrisma.notificationOutbox.count({ where: { status: { in: ['PENDIENTE', 'EN_PROCESO'] } } });
        if (remaining === 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await Promise.all([rep1.stop(), rep2.stop()]);

      expect(await appPrisma.notificationOutbox.count({ where: { status: 'ENVIADO' } })).toBe(expectedTotalOutbox);
      const mailpitMessages = await mailpit.listMessages();
      expect(mailpitMessages).toHaveLength(expectedTotalOutbox);

      // Inspeccionar cuerpos reales entregados en Mailpit (0 PII cruzada, America/Bogota, CI-06, D-11)
      const details = await Promise.all(mailpitMessages.map((m) => mailpit.getMessage(m.ID)));
      for (const msg of details) {
        // MC-RN-083: nunca revela correos de otros inscritos en To/Cc/Bcc
        expect(msg.To).toHaveLength(1);
        expect(msg.Cc ?? []).toHaveLength(0);
        expect(msg.Bcc ?? []).toHaveLength(0);
      }

      const emailsForOff = details.filter((m) => m.To[0]?.Address === attendeeOffEmail);
      // attendeeOff (emailReminders=false) recibió esenciales: 2 confirmaciones, 2 reprogramaciones CI-06, 1 cancelación D-11 = 5
      expect(emailsForOff).toHaveLength(5);
      expect(
        emailsForOff.some(
          (m) =>
            m.Subject.includes('Inscripción Confirmada') &&
            m.HTML.includes('10/05/2032, 1:30 p. m. (America/Bogota)'),
        ),
      ).toBe(true);
      expect(
        emailsForOff.some(
          (m) =>
            m.Subject.includes('Reprogramación de evento: Taller Diferido D03 Mailpit') &&
            m.HTML.includes('13/05/2032, 6:00 p. m. (America/Bogota)') &&
            m.HTML.includes('Sala D03 Nueva'),
        ),
      ).toBe(true);
      expect(
        emailsForOff.some(
          (m) =>
            m.Subject.includes('Evento cancelado: Jornada Resend Mailpit Directa') &&
            m.HTML.includes('Cierre preventivo de bloque por mantenimiento eléctrico.') &&
            m.HTML.includes('10/05/2032, 1:30 p. m. (America/Bogota)'),
        ),
      ).toBe(true);

      // 4. Escenarios de resiliencia reales con Mailpit:
      //    (a) hang_after_smtp > timeout -> AbortSignal DELIVERY_TIMEOUT -> reintento con Idempotency-Key deduplicado -> 1 correo en Mailpit
      //    (b) 429 con Retry-After + 503 transitorio -> recuperan y entregan en Mailpit
      //    (c) 422 permanente -> FALLIDO inmediato con 0 correos en Mailpit
      //    (d) canal no soportado ('SMS') -> FALLIDO permanente, nunca ENVIADO silencioso
      await mailpit.clearMessages();
      mailpit.resetBridgeState();
      await appPrisma.notificationOutbox.deleteMany({});

      let faultClockMs = bridgeClockMs;
      const ttlWarnLogs: Array<Record<string, unknown>> = [];
      const faultLogger = {
        info: () => {},
        warn: (obj: object) => ttlWarnLogs.push(obj as Record<string, unknown>),
        error: () => {},
      };
      const faultRepo = new PrismaNotificationRepository(appPrisma, {
        workerId: 'mailpit-fault-worker',
        clock: () => new Date(faultClockMs),
      });
      const shortTimeoutSender = new ResendOutboxEmailSender('re_mailpit_test_key', baseCfg.emailFrom, {
        sendTimeoutMs: 200,
        baseUrl: mailpit.resendBridgeBaseUrl,
        clock: () => faultClockMs,
        logger: faultLogger,
      });
      const faultProcessor = new OutboxProcessorService(faultRepo, shortTimeoutSender, {
        workerId: 'mailpit-fault-worker',
        sendTimeoutMs: 200,
        retryPolicy: new OutboxRetryPolicy({ random: () => 0 }),
      });

      const hangMsg = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: attendeeOnId,
          eventType: 'EVENT_APPROVED',
          idempotencyKey: `mc:v1:PR35:hang:${randomUUID()}`,
          channel: 'EMAIL',
          destination: attendeeOnEmail,
          subject: 'Timeout tras aceptado por proveedor',
          content: 'Debe deduplicarse por Idempotency-Key en el reintento',
          status: 'PENDIENTE',
        },
      });
      let hangAttempt = 0;
      mailpit.setFaultHandler((ctx) => {
        if (ctx.subject === 'Timeout tras aceptado por proveedor') {
          hangAttempt++;
          if (hangAttempt === 1) {
            return { type: 'hang_after_smtp', delayMs: 600 };
          }
        }
        return { type: 'deliver' };
      });
      expect(await faultProcessor.processPendingMessages(10)).toEqual({ processed: 0, failed: 1 });
      const afterHang = await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: hangMsg.id } });
      expect(afterHang.status).toBe('PENDIENTE');
      expect(afterHang.retryCount).toBe(1);

      // Avanzar reloj tras backoff (~60 s) -> reintenta con misma Idempotency-Key -> puente deduplica -> ENVIADO y 1 solo email en Mailpit
      faultClockMs += 60_000;
      expect(await faultProcessor.processPendingMessages(10)).toEqual({ processed: 1, failed: 0 });
      expect((await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: hangMsg.id } })).status).toBe('ENVIADO');
      expect(mailpit.recordedHttpCalls.some((c) => c.deduplicated)).toBe(true);
      expect(await mailpit.listMessages()).toHaveLength(1);

      // (b) + (c) + (d) en lote: 429 con Retry-After=90, 503 transitorio, 422 permanente, canal 'SMS' no soportado
      await mailpit.clearMessages();
      const msg429 = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: attendeeOnId,
          channel: 'EMAIL',
          destination: attendeeOnEmail,
          subject: 'Caso 429 Retry-After',
          content: 'Reintenta tras Retry-After',
          status: 'PENDIENTE',
        },
      });
      const msg503 = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: attendeeOnId,
          channel: 'EMAIL',
          destination: attendeeOnEmail,
          subject: 'Caso 503 Transitorio',
          content: 'Reintenta tras 503',
          status: 'PENDIENTE',
        },
      });
      const msg422 = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: attendeeOnId,
          channel: 'EMAIL',
          destination: attendeeOnEmail,
          subject: 'Caso 422 Permanente',
          content: 'No debe reintentarse',
          status: 'PENDIENTE',
        },
      });
      const msgSms = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: attendeeOnId,
          channel: 'SMS',
          destination: '+573001234567',
          subject: 'Caso Canal SMS',
          content: 'Nunca debe marcarse ENVIADO silencioso',
          status: 'PENDIENTE',
        },
      });

      const seenSubjects = new Map<string, number>();
      mailpit.setFaultHandler((ctx) => {
        const count = (seenSubjects.get(ctx.subject) ?? 0) + 1;
        seenSubjects.set(ctx.subject, count);
        if (ctx.subject === 'Caso 429 Retry-After' && count === 1) {
          return {
            type: 'http_error',
            statusCode: 429,
            name: 'rate_limit_exceeded',
            message: 'Too many requests',
            headers: { 'Retry-After': '90' },
          };
        }
        if (ctx.subject === 'Caso 503 Transitorio' && count === 1) {
          return {
            type: 'http_error',
            statusCode: 503,
            name: 'internal_server_error',
            message: 'Upstream temporary failure',
          };
        }
        if (ctx.subject === 'Caso 422 Permanente') {
          return {
            type: 'http_error',
            statusCode: 422,
            name: 'validation_error',
            message: 'Invalid domain',
          };
        }
        return { type: 'deliver' };
      });

      expect(await faultProcessor.processPendingMessages(10)).toEqual({ processed: 0, failed: 4 });
      const row429First = await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: msg429.id } });
      const row503First = await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: msg503.id } });
      const row422First = await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: msg422.id } });
      const rowSmsFirst = await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: msgSms.id } });

      expect(row429First).toMatchObject({ status: 'PENDIENTE', retryCount: 1 });
      expect(row429First.nextRetryAt?.getTime()).toBe(faultClockMs + 90_000);
      expect(row503First).toMatchObject({ status: 'PENDIENTE', retryCount: 1 });
      expect(row422First).toMatchObject({ status: 'FALLIDO', retryCount: 1, nextRetryAt: null });
      expect(rowSmsFirst).toMatchObject({ status: 'FALLIDO', retryCount: 1, nextRetryAt: null });

      // Avanzar 60s -> solo msg503 está listo (msg429 espera 90s); avanzar +30s -> msg429 también se entrega
      faultClockMs += 60_000;
      expect(await faultProcessor.processPendingMessages(10)).toEqual({ processed: 1, failed: 0 });
      faultClockMs += 30_000;
      expect(await faultProcessor.processPendingMessages(10)).toEqual({ processed: 1, failed: 0 });

      const finalMailpit = await mailpit.listMessages();
      expect(finalMailpit.map((m) => m.Subject).sort()).toEqual([
        'Caso 429 Retry-After',
        'Caso 503 Transitorio',
      ]);
      expect((await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: msg422.id } })).status).toBe('FALLIDO');
      expect((await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: msgSms.id } })).status).toBe('FALLIDO');

      // (e) Superado el TTL de 24 h: notificaciones esenciales no se bloquean, conservan su clave y muestran at-least-once real
      await mailpit.clearMessages();
      mailpit.resetBridgeState();
      ttlWarnLogs.length = 0;

      const expiredKey = `mc:v1:PR35:expired-ttl:${randomUUID()}`;
      const expiredEssentialMsg = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: attendeeOffId,
          eventType: 'EVENT_CANCELLED',
          idempotencyKey: expiredKey,
          channel: 'EMAIL',
          destination: attendeeOffEmail,
          subject: 'Cancelación tras 25h',
          content: 'Evento cancelado por fuerza mayor (supera 24h TTL)',
          status: 'PENDIENTE',
          createdAt: new Date(faultClockMs - 25 * 60 * 60 * 1_000),
        },
      });
      const afterTtlKey = `mc:v1:PR35:post-ttl-hang:${randomUUID()}`;
      const postTtlHangMsg = await appPrisma.notificationOutbox.create({
        data: {
          recipientId: attendeeOnId,
          eventType: 'EVENT_RESCHEDULED',
          idempotencyKey: afterTtlKey,
          channel: 'EMAIL',
          destination: attendeeOnEmail,
          subject: 'Reintento tras expirar TTL proveedor',
          content: 'Reprogramación esencial entregada at-least-once',
          status: 'PENDIENTE',
          createdAt: new Date(faultClockMs),
        },
      });

      let postTtlAttempt = 0;
      mailpit.setFaultHandler((ctx) => {
        if (ctx.subject === 'Reintento tras expirar TTL proveedor') {
          postTtlAttempt++;
          if (postTtlAttempt === 1) {
            return { type: 'hang_after_smtp', delayMs: 600 };
          }
        }
        return { type: 'deliver' };
      });

      expect(await faultProcessor.processPendingMessages(10)).toEqual({ processed: 1, failed: 1 });
      expect((await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: expiredEssentialMsg.id } })).status).toBe('ENVIADO');
      expect(
        ttlWarnLogs.some(
          (entry) => entry.outboxId === expiredEssentialMsg.id && entry.idempotencyTtlExpired === true && entry.outcome === 'idempotency_ttl_expired',
        ),
      ).toBe(true);

      // Avanzar ambos relojes (worker + puente Resend/Mailpit) 25 horas: el caché 24h del proveedor expiró
      faultClockMs += 25 * 60 * 60 * 1_000;
      bridgeClockMs += 25 * 60 * 60 * 1_000;

      expect(await faultProcessor.processPendingMessages(10)).toEqual({ processed: 1, failed: 0 });
      expect((await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: postTtlHangMsg.id } })).status).toBe('ENVIADO');
      const postTtlHttpCalls = mailpit.recordedHttpCalls.filter((c) => c.idempotencyKey === afterTtlKey);
      expect(postTtlHttpCalls).toHaveLength(1);
      expect(postTtlHttpCalls[0]!.deduplicated).toBe(false);
      expect(
        ttlWarnLogs.some(
          (entry) => entry.outboxId === postTtlHangMsg.id && entry.idempotencyTtlExpired === true,
        ),
      ).toBe(true);
      const afterTtlMailpit = await mailpit.listMessages();
      expect(afterTtlMailpit.filter((m) => m.Subject === 'Cancelación tras 25h')).toHaveLength(1);
      expect(afterTtlMailpit.filter((m) => m.Subject === 'Reintento tras expirar TTL proveedor')).toHaveLength(2);
    } finally {
      await httpApp.close().catch(() => undefined);
      await mailpit.stop().catch(() => undefined);
    }
  }, 120_000);

  it('ejecuta los 4 jobs periódicos in-process con locks multi-réplica, fencing, PgBouncer :6432 y Mailpit (PR-3.6)', async () => {
    const mailpit: MailpitHarness = await startMailpitHarness();
    let fenceClockMs = Date.parse('2026-12-22T14:59:50.000Z');
    const virtualNowMs = Date.parse('2026-12-22T15:00:00.000Z');
    const fenceClock = (): Date => new Date(fenceClockMs);
    const virtualClock = (): Date => new Date(virtualNowMs);

    const orgId = randomUUID();
    const uOnId = randomUUID();
    const uOffId = randomUUID();
    const uLateId = randomUUID();
    const uCancelledId = randomUUID();
    const uFutureId = randomUUID();
    const suffix = orgId.slice(0, 8);

    const uOnEmail = `rem-on-${suffix}@escuelaing.edu.co`;
    const uOffEmail = `rem-off-${suffix}@escuelaing.edu.co`;
    const uLateEmail = `rem-late-${suffix}@escuelaing.edu.co`;
    const uCancelledEmail = `rem-canc-${suffix}@escuelaing.edu.co`;
    const uFutureEmail = `rem-fut-${suffix}@escuelaing.edu.co`;
    const orgEmail = `rem-org-${suffix}@escuelaing.edu.co`;

    try {
      const building = await appPrisma.building.create({
        data: { code: `B36-${suffix}`, name: `Bloque PR36 ${suffix}`, universityId: 'ECI' },
      });
      const buildingId = building.id;

      const createUser = async (id: string, email: string, fullName: string, emailReminders = true) => {
        await appPrisma.user.create({
          data: {
            id,
            email,
            isEmailVerified: true,
            isActive: true,
            profile: {
              create: {
                fullName,
                emailReminders,
              },
            },
          },
        });
      };

      await createUser(orgId, orgEmail, 'Organizador PR36');
      await createUser(uOnId, uOnEmail, 'Asistente Email On', true);
      await createUser(uOffId, uOffEmail, 'Asistente Email Off', false);
      await createUser(uLateId, uLateEmail, 'Asistente Tardio', true);
      await createUser(uCancelledId, uCancelledEmail, 'Asistente Cancelado', true);
      await createUser(uFutureId, uFutureEmail, 'Asistente Futuro', true);

      const tNow = virtualNowMs;
      const in35Min = new Date(tNow + 35 * 60_000);
      const in3h = new Date(tNow + 3 * 60 * 60_000);
      const in75Min = new Date(tNow + 75 * 60_000);
      const in4h = new Date(tNow + 4 * 60 * 60_000);

      // Eventos para Job A (-1h) y Job B (+7d)
      const eReminderId = randomUUID();
      const eFutureId = randomUUID();
      const eArchiveEligibleId = randomUUID();
      const eArchiveBoundaryId = randomUUID();
      const eDraftOldId = randomUUID();

      await appPrisma.event.createMany({
        data: [
          {
            id: eReminderId,
            title: `Taller PR36 Recordatorio ${suffix}`,
            description: 'Evento en ventana de 1 hora',
            category: 'ACADEMICO',
            organizerId: orgId,
            organizerName: 'Organizador PR36',
            buildingId,
            specificLocation: 'Auditorio A-101',
            startTime: in35Min,
            endTime: in3h,
            originalEndTime: in3h,
            status: 'PUBLICADO',
            maxCapacity: 100,
            availableCapacity: 95,
          },
          {
            id: eFutureId,
            title: `Charla PR36 Fuera Ventana ${suffix}`,
            description: 'Evento fuera de ventana de 1 hora',
            category: 'ACADEMICO',
            organizerId: orgId,
            organizerName: 'Organizador PR36',
            buildingId,
            specificLocation: 'Auditorio A-102',
            startTime: in75Min,
            endTime: in4h,
            originalEndTime: in4h,
            status: 'PUBLICADO',
            maxCapacity: 100,
            availableCapacity: 99,
          },
          {
            id: eArchiveEligibleId,
            title: `Conferencia PR36 Archivable ${suffix}`,
            description: 'Evento finalizado hace más de 7 días',
            category: 'INSTITUCIONAL',
            organizerId: orgId,
            organizerName: 'Organizador PR36',
            buildingId,
            specificLocation: 'Aula D-201',
            startTime: new Date(tNow - (7 * 24 * 60 + 120) * 60_000),
            endTime: new Date(tNow - (7 * 24 * 60 + 1) * 60_000),
            originalEndTime: new Date(tNow - (7 * 24 * 60 + 1) * 60_000),
            status: 'PUBLICADO',
            isFeatured: true,
            stateVersion: 2,
          },
          {
            id: eArchiveBoundaryId,
            title: `Conferencia PR36 Frontera Exacta ${suffix}`,
            description: 'Evento finalizado hace exactamente 7 días',
            category: 'INSTITUCIONAL',
            organizerId: orgId,
            organizerName: 'Organizador PR36',
            buildingId,
            specificLocation: 'Aula D-202',
            startTime: new Date(tNow - (7 * 24 * 60 + 60) * 60_000),
            endTime: new Date(tNow - 7 * 24 * 60 * 60_000),
            originalEndTime: new Date(tNow - 7 * 24 * 60 * 60_000),
            status: 'PUBLICADO',
            isFeatured: true,
            stateVersion: 1,
          },
          {
            id: eDraftOldId,
            title: `Borrador Antiguo ${suffix}`,
            description: 'No debe archivarse automáticamente',
            category: 'CULTURAL',
            organizerId: orgId,
            organizerName: 'Organizador PR36',
            buildingId,
            specificLocation: 'Aula D-203',
            startTime: new Date(tNow - 15 * 24 * 60 * 60_000),
            endTime: new Date(tNow - 14 * 24 * 60 * 60_000),
            originalEndTime: new Date(tNow - 14 * 24 * 60 * 60_000),
            status: 'BORRADOR',
          },
        ],
      });

      const regOnId = randomUUID();
      const regOffId = randomUUID();
      const regLateId = randomUUID();
      const regCancelledId = randomUUID();
      const regFutureId = randomUUID();

      await appPrisma.eventRegistration.createMany({
        data: [
          {
            id: regOnId,
            eventId: eReminderId,
            userId: uOnId,
            status: 'CONFIRMADA',
            registeredAt: new Date(in35Min.getTime() - 2 * 60 * 60_000),
            cycleCount: 1,
          },
          {
            id: regOffId,
            eventId: eReminderId,
            userId: uOffId,
            status: 'CONFIRMADA',
            registeredAt: new Date(in35Min.getTime() - 2 * 60 * 60_000),
            cycleCount: 1,
          },
          {
            id: regLateId,
            eventId: eReminderId,
            userId: uLateId,
            status: 'CONFIRMADA',
            registeredAt: new Date(in35Min.getTime() - 20 * 60_000), // < 1 h antes -> omitida (FA-04)
            cycleCount: 1,
          },
          {
            id: regCancelledId,
            eventId: eReminderId,
            userId: uCancelledId,
            status: 'CANCELADA',
            cancelledAt: new Date(tNow - 30 * 60_000),
            registeredAt: new Date(in35Min.getTime() - 2 * 60 * 60_000),
            cycleCount: 1,
          },
          {
            id: regFutureId,
            eventId: eFutureId,
            userId: uFutureId,
            status: 'CONFIRMADA',
            registeredAt: new Date(in75Min.getTime() - 3 * 60 * 60_000),
            cycleCount: 1,
          },
        ],
      });

      // Datos para Job C (+180 días audit_logs)
      const oldAuditId = randomUUID();
      const boundaryAuditId = randomUUID();
      const recentAuditId = randomUUID();
      await appPrisma.auditLog.createMany({
        data: [
          {
            id: oldAuditId,
            actorId: orgId,
            action: `TEST_PR36_OLD_${suffix}`,
            targetEntity: 'Event',
            targetId: eArchiveEligibleId,
            ipAddress: '127.0.0.1',
            createdAt: new Date(tNow - (180 * 24 * 60 + 1) * 60_000),
          },
          {
            id: boundaryAuditId,
            actorId: orgId,
            action: `TEST_PR36_BOUNDARY_${suffix}`,
            targetEntity: 'Event',
            targetId: eArchiveBoundaryId,
            ipAddress: '127.0.0.1',
            createdAt: new Date(tNow - 180 * 24 * 60 * 60_000),
          },
          {
            id: recentAuditId,
            actorId: orgId,
            action: `TEST_PR36_RECENT_${suffix}`,
            targetEntity: 'Event',
            targetId: eReminderId,
            ipAddress: '127.0.0.1',
            createdAt: new Date(tNow - 10 * 24 * 60 * 60_000),
          },
        ],
      });

      // Datos para Job D (tokens expirados)
      await appPrisma.user.update({
        where: { id: uOnId },
        data: {
          passwordResetToken: `expired-reset-${suffix}`,
          passwordResetExpiresAt: new Date(tNow - 60_000),
          emailVerificationToken: `expired-verif-${suffix}`,
          emailVerificationExpiresAt: new Date(tNow - 1_000),
        },
      });
      await appPrisma.user.update({
        where: { id: uOffId },
        data: {
          passwordResetToken: `valid-reset-${suffix}`,
          passwordResetExpiresAt: new Date(tNow + 30 * 60_000),
          emailVerificationToken: `valid-verif-${suffix}`,
          emailVerificationExpiresAt: new Date(tNow + 30 * 60_000),
        },
      });

      const rtExpiredSlidingId = randomUUID();
      const rtExpiredAbsoluteId = randomUUID();
      const rtRevokedUnexpiredId = randomUUID();
      const rtActiveValidId = randomUUID();
      await appPrisma.refreshToken.createMany({
        data: [
          {
            id: rtExpiredSlidingId,
            userId: uOnId,
            tokenHash: `hash-slid-${suffix}`,
            isRevoked: false,
            expiresAt: new Date(tNow - 5_000),
            absoluteExpiresAt: new Date(tNow + 12 * 60 * 60_000),
          },
          {
            id: rtExpiredAbsoluteId,
            userId: uOnId,
            tokenHash: `hash-abs-${suffix}`,
            isRevoked: false,
            expiresAt: new Date(tNow + 60 * 60_000),
            absoluteExpiresAt: new Date(tNow),
          },
          {
            id: rtRevokedUnexpiredId,
            userId: uOffId,
            tokenHash: `hash-rev-${suffix}`,
            isRevoked: true,
            expiresAt: new Date(tNow + 60 * 60_000),
            absoluteExpiresAt: new Date(tNow + 12 * 60 * 60_000),
          },
          {
            id: rtActiveValidId,
            userId: uOffId,
            tokenHash: `hash-ok-${suffix}`,
            isRevoked: false,
            expiresAt: new Date(tNow + 60 * 60_000),
            absoluteExpiresAt: new Date(tNow + 12 * 60 * 60_000),
          },
        ],
      });

      // Construcción de 2 réplicas independientes sobre PgBouncer (:6432)
      const uow = new PrismaUnitOfWork(appPrisma);
      const outboxWriter = new PrismaTransactionalOutboxWriter(appPrisma);
      const eventPeriodicService = new EventPeriodicJobsService(
        new PrismaEventMaintenanceRepository(appPrisma, new EventEntityMapper()),
        uow,
        outboxWriter,
      );
      const auditRetentionService = new AuditRetentionService(
        new PrismaAuditRetentionRepository(appPrisma),
      );
      const authTokenCleanupService = new AuthTokenCleanupService(
        new PrismaAuthTokenCleanupRepository(appPrisma),
      );

      const fenceRepoA = new PrismaBackgroundJobLockRepository(appPrisma, { clock: fenceClock });
      const fenceRepoB = new PrismaBackgroundJobLockRepository(appPrisma, { clock: fenceClock });
      const lockRepoA = new PrismaBackgroundJobLockRepository(appPrisma, { clock: virtualClock });
      const lockRepoB = new PrismaBackgroundJobLockRepository(appPrisma, { clock: virtualClock });

      const buildJobsForReplica = (): PeriodicJobDefinition[] => [
        {
          jobName: 'EVENT_REMINDER_1H',
          intervalMs: 60_000,
          leaseDurationMs: 30_000,
          async run(ctx) {
            const res = await eventPeriodicService.dispatchUpcomingEventReminders(ctx);
            return {
              processedCount: res.claimedCount,
              completed: res.completed,
              ...(res.interruptedReason ? { interruptedReason: res.interruptedReason } : {}),
              details: { ...res },
            };
          },
        },
        {
          jobName: 'AUTO_ARCHIVE_EVENTS',
          intervalMs: 900_000,
          leaseDurationMs: 30_000,
          async run(ctx) {
            const res = await eventPeriodicService.archiveExpiredPublishedEvents(ctx);
            return {
              processedCount: res.archivedCount,
              completed: res.completed,
              ...(res.interruptedReason ? { interruptedReason: res.interruptedReason } : {}),
              details: { ...res },
            };
          },
        },
        {
          jobName: 'PURGE_AUDIT_LOGS',
          intervalMs: 3_600_000,
          leaseDurationMs: 30_000,
          async run(ctx) {
            const res = await auditRetentionService.purgeExpiredAuditLogs(ctx);
            return {
              processedCount: res.deletedCount,
              completed: res.completed,
              ...(res.interruptedReason ? { interruptedReason: res.interruptedReason } : {}),
              details: { ...res },
            };
          },
        },
        {
          jobName: 'CLEANUP_EXPIRED_TOKENS',
          intervalMs: 3_600_000,
          leaseDurationMs: 30_000,
          async run(ctx) {
            const res = await authTokenCleanupService.cleanupExpiredTokens(ctx);
            return {
              processedCount: res.totalCleanedCount,
              completed: res.completed,
              ...(res.interruptedReason ? { interruptedReason: res.interruptedReason } : {}),
              details: { ...res },
            };
          },
        },
      ];

      // 1. Prueba directa de fencing y recuperación de lock expirado en PostgreSQL real
      const crashedLock = await fenceRepoA.acquireLock({
        jobName: 'PR36_FENCE_CHECK',
        workerId: 'replica-crashed',
        leaseDurationMs: 5_000,
      });
      expect(crashedLock).not.toBeNull();
      expect(
        await fenceRepoB.acquireLock({
          jobName: 'PR36_FENCE_CHECK',
          workerId: 'replica-B',
          leaseDurationMs: 5_000,
        }),
      ).toBeNull();

      fenceClockMs += 10_000; // Expira el lease de replica-crashed sin mover virtualNowMs
      const recoveredLock = await fenceRepoB.acquireLock({
        jobName: 'PR36_FENCE_CHECK',
        workerId: 'replica-B',
        leaseDurationMs: 15_000,
      });
      expect(recoveredLock).not.toBeNull();
      expect(recoveredLock!.lockedBy).toBe('replica-B');
      expect(
        await fenceRepoA.releaseLock({
          jobName: 'PR36_FENCE_CHECK',
          workerId: 'replica-crashed',
          lockToken: crashedLock!.lockToken,
          markCompleted: true,
        }),
      ).toBe(false);
      expect(
        await fenceRepoB.releaseLock({
          jobName: 'PR36_FENCE_CHECK',
          workerId: 'replica-B',
          lockToken: recoveredLock!.lockToken,
          markCompleted: true,
        }),
      ).toBe(true);

      const runnerA = new PeriodicJobRunnerService(lockRepoA, buildJobsForReplica(), {
        workerId: 'replica-A',
        clock: virtualClock,
      });
      const runnerB = new PeriodicJobRunnerService(lockRepoB, buildJobsForReplica(), {
        workerId: 'replica-B',
        clock: virtualClock,
      });

      // Limpiar outbox residual de pruebas previas antes de ejecutar el worker hacia Mailpit
      await appPrisma.notificationOutbox.deleteMany({});
      await mailpit.clearMessages();

      // 2. Carrera concurrente de 2 réplicas para todos los 4 jobs (entre las dos ejecutan exactamente 4 jobs)
      const [summaryA, summaryB] = await Promise.all([
        runnerA.runDueJobs(),
        runnerB.runDueJobs(),
      ]);
      expect(summaryA.failed).toBe(0);
      expect(summaryB.failed).toBe(0);
      expect(summaryA.executed + summaryB.executed).toBe(4);

      // Despacho Outbox hacia Mailpit mediante InProcessWorkerScheduler (reutilizando infraestructura PR-3.4/3.5)
      const outboxProcessor = new OutboxProcessorService(
        new PrismaNotificationRepository(appPrisma, { workerId: 'pr36-worker' }),
        new ResendOutboxEmailSender('re_mailpit_test_key', 'ECI MyCampus <notificaciones@escuelaing.edu.co>', {
          baseUrl: mailpit.resendBridgeBaseUrl,
        }),
        { workerId: 'pr36-worker', concurrency: 2, retryPolicy: new OutboxRetryPolicy() },
      );
      const scheduler = new InProcessWorkerScheduler(outboxProcessor, {
        periodicJobRunner: runnerA,
      });
      await scheduler.runOnce();

      // Verificaciones Job A: recordatorios -1 h sin duplicados
      const outboxRows = await appPrisma.notificationOutbox.findMany({
        where: { eventType: 'EVENT_REMINDER_1H', recipientId: { in: [uOnId, uOffId, uLateId, uCancelledId, uFutureId] } },
      });
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0]!.recipientId).toBe(uOnId);
      expect(outboxRows[0]!.status).toBe('ENVIADO');

      const inAppRows = await appPrisma.inAppNotification.findMany({
        where: { userId: { in: [uOnId, uOffId, uLateId, uCancelledId, uFutureId] } },
      });
      expect(inAppRows.map((r) => r.userId).sort()).toEqual([uOffId, uOnId].sort());

      const mailpitMessages = await mailpit.listMessages();
      const reminderEmails = mailpitMessages.filter((m) => m.Subject.includes(suffix));
      expect(reminderEmails).toHaveLength(1);
      expect(reminderEmails[0]!.To.map((t) => t.Address)).toEqual([uOnEmail]);

      expect((await appPrisma.eventRegistration.findUniqueOrThrow({ where: { id: regOnId } })).reminderSentAt).not.toBeNull();
      expect((await appPrisma.eventRegistration.findUniqueOrThrow({ where: { id: regOffId } })).reminderSentAt).not.toBeNull();
      expect((await appPrisma.eventRegistration.findUniqueOrThrow({ where: { id: regLateId } })).reminderSentAt).toBeNull();
      expect((await appPrisma.eventRegistration.findUniqueOrThrow({ where: { id: regCancelledId } })).reminderSentAt).toBeNull();
      expect((await appPrisma.eventRegistration.findUniqueOrThrow({ where: { id: regFutureId } })).reminderSentAt).toBeNull();

      // Re-ejecución forzada del runner no genera duplicados
      await runnerB.runDueJobs({ force: true });
      await scheduler.runOnce();
      expect((await mailpit.listMessages()).filter((m) => m.Subject.includes(suffix))).toHaveLength(1);

      // Verificaciones Job B: archivado +7 días estricto
      const archivedEvent = await appPrisma.event.findUniqueOrThrow({ where: { id: eArchiveEligibleId } });
      expect(archivedEvent.status).toBe('ARCHIVADO');
      expect(archivedEvent.isFeatured).toBe(false);
      expect(archivedEvent.stateVersion).toBe(3);

      const boundaryEvent = await appPrisma.event.findUniqueOrThrow({ where: { id: eArchiveBoundaryId } });
      expect(boundaryEvent.status).toBe('PUBLICADO');
      expect(boundaryEvent.isFeatured).toBe(true);
      expect(boundaryEvent.stateVersion).toBe(1);

      expect((await appPrisma.event.findUniqueOrThrow({ where: { id: eDraftOldId } })).status).toBe('BORRADOR');

      // Verificaciones Job C: purga auditoría +180 días y ausencia de HTTP DELETE
      expect(await appPrisma.auditLog.findUnique({ where: { id: oldAuditId } })).toBeNull();
      expect(await appPrisma.auditLog.findUnique({ where: { id: boundaryAuditId } })).not.toBeNull();
      expect(await appPrisma.auditLog.findUnique({ where: { id: recentAuditId } })).not.toBeNull();

      // Verificaciones Job D: limpieza de tokens sin dañar usuarios ni reuso de RefreshToken revocado vigente
      const cleanedUser = await appPrisma.user.findUniqueOrThrow({ where: { id: uOnId } });
      expect(cleanedUser.passwordResetToken).toBeNull();
      expect(cleanedUser.passwordResetExpiresAt).toBeNull();
      expect(cleanedUser.emailVerificationToken).toBeNull();
      expect(cleanedUser.emailVerificationExpiresAt).toBeNull();

      const keptUser = await appPrisma.user.findUniqueOrThrow({ where: { id: uOffId } });
      expect(keptUser.passwordResetToken).toBe(`valid-reset-${suffix}`);
      expect(keptUser.emailVerificationToken).toBe(`valid-verif-${suffix}`);

      expect(await appPrisma.refreshToken.findUnique({ where: { id: rtExpiredSlidingId } })).toBeNull();
      expect(await appPrisma.refreshToken.findUnique({ where: { id: rtExpiredAbsoluteId } })).toBeNull();
      expect(await appPrisma.refreshToken.findUnique({ where: { id: rtRevokedUnexpiredId } })).not.toBeNull();
      expect(await appPrisma.refreshToken.findUnique({ where: { id: rtActiveValidId } })).not.toBeNull();

      await scheduler.stop();

      // 3. Verificación PG16 + PgBouncer: interrupción por stopSignal libera lock sin actualizar last_run_at y recupera el lote restante
      const eInterruptId = randomUUID();
      await appPrisma.event.create({
        data: {
          id: eInterruptId,
          title: `Taller PR36 Interrupción Shutdown ${suffix}`,
          description: 'Evento multi-lote para verificar interrupción limpia en shutdown',
          category: 'ACADEMICO',
          organizerId: orgId,
          organizerName: 'Organizador PR36',
          buildingId,
          specificLocation: 'Auditorio B-201',
          startTime: in35Min,
          endTime: in3h,
          originalEndTime: in3h,
          status: 'PUBLICADO',
          maxCapacity: 50,
          availableCapacity: 48,
        },
      });
      const batchRepoA = new PrismaEventMaintenanceRepository(appPrisma, new EventEntityMapper());
      const batchService = new EventPeriodicJobsService(batchRepoA, uow, outboxWriter, {
        reminderBatchSize: 1,
      });
      const rInterrupted1 = await appPrisma.eventRegistration.create({
        data: {
          id: randomUUID(),
          eventId: eInterruptId,
          userId: uLateId,
          status: 'CONFIRMADA',
          registeredAt: new Date(in35Min.getTime() - 3 * 60 * 60_000),
          cycleCount: 1,
        },
      });
      const rInterrupted2 = await appPrisma.eventRegistration.create({
        data: {
          id: randomUUID(),
          eventId: eInterruptId,
          userId: uCancelledId,
          status: 'CONFIRMADA',
          registeredAt: new Date(in35Min.getTime() - 3 * 60 * 60_000),
          cycleCount: 1,
        },
      });

      const interruptJobName = `PR36_SHUTDOWN_INTERRUPT_${suffix}`;
      const stopCtrl = new AbortController();
      let pgClaimBatches = 0;
      const origClaimPg = batchRepoA.claimDueReminderCandidatesTx.bind(batchRepoA);
      batchRepoA.claimDueReminderCandidatesTx = async (n, w, b, tx) => {
        pgClaimBatches += 1;
        const rows = await origClaimPg(n, w, b, tx);
        if (pgClaimBatches === 1) {
          stopCtrl.abort(new Error('Graceful shutdown mid-batches'));
        }
        return rows;
      };

      const interruptRunner = new PeriodicJobRunnerService(
        lockRepoA,
        [
          {
            jobName: interruptJobName,
            intervalMs: 3_600_000,
            leaseDurationMs: 30_000,
            async run(ctx) {
              const res = await batchService.dispatchUpcomingEventReminders(ctx);
              return {
                processedCount: res.claimedCount,
                completed: res.completed,
                interruptedReason: res.interruptedReason,
              };
            },
          },
        ],
        { workerId: 'pg-replica-interrupt', clock: virtualClock },
      );

      const interruptedRun = await interruptRunner.runDueJobs({ stopSignal: stopCtrl.signal });
      expect(pgClaimBatches).toBe(1);
      expect(interruptedRun).toEqual({
        executed: 0,
        interrupted: 1,
        skippedLockBusy: 0,
        skippedNotDue: 0,
        failed: 0,
        results: [
          {
            jobName: interruptJobName,
            status: 'interrupted',
            processedCount: 1,
            interruptedReason: 'aborted',
          },
        ],
      });

      const lockAfterInterrupt = await appPrisma.backgroundJobLock.findUniqueOrThrow({
        where: { jobName: interruptJobName },
      });
      expect(lockAfterInterrupt.lockedBy).toBeNull();
      expect(lockAfterInterrupt.lockToken).toBeNull();
      expect(lockAfterInterrupt.lastRunAt).toBeNull();

      // Una réplica distinta ejecuta inmediatamente el segundo lote pendiente y ahora sí completa
      const recoveryRunner = new PeriodicJobRunnerService(
        lockRepoB,
        [
          {
            jobName: interruptJobName,
            intervalMs: 3_600_000,
            leaseDurationMs: 30_000,
            async run(ctx) {
              const res = await batchService.dispatchUpcomingEventReminders(ctx);
              return {
                processedCount: res.claimedCount,
                completed: res.completed,
                interruptedReason: res.interruptedReason,
              };
            },
          },
        ],
        { workerId: 'pg-replica-recovery', clock: virtualClock },
      );

      const recoveredRun = await recoveryRunner.runDueJobs();
      expect(recoveredRun.executed).toBe(1);
      expect(recoveredRun.interrupted).toBe(0);
      expect(
        (await appPrisma.eventRegistration.findUniqueOrThrow({ where: { id: rInterrupted1.id } })).reminderSentAt,
      ).not.toBeNull();
      expect(
        (await appPrisma.eventRegistration.findUniqueOrThrow({ where: { id: rInterrupted2.id } })).reminderSentAt,
      ).not.toBeNull();
      expect(
        (await appPrisma.backgroundJobLock.findUniqueOrThrow({ where: { jobName: interruptJobName } })).lastRunAt,
      ).not.toBeNull();

      // 4. Verificación PG16 + PgBouncer: releaseLock(markCompleted: true) exige vigencia del lease y runner no avanza throttling local si falla
      const expiredTokenJobName = `PR36_EXPIRED_RELEASE_${suffix}`;
      const expiredLock = await fenceRepoA.acquireLock({
        jobName: expiredTokenJobName,
        workerId: 'pg-replica-expired',
        leaseDurationMs: 5_000,
      });
      expect(expiredLock).not.toBeNull();

      fenceClockMs += 5_000; // Frontera exacta locked_until == pgNow sin reemplazo de token
      expect(
        await fenceRepoA.releaseLock({
          jobName: expiredTokenJobName,
          workerId: 'pg-replica-expired',
          lockToken: expiredLock!.lockToken,
          markCompleted: true,
        }),
      ).toBe(false);
      const rowAfterExpiredRelease = await appPrisma.backgroundJobLock.findUniqueOrThrow({
        where: { jobName: expiredTokenJobName },
      });
      expect(rowAfterExpiredRelease.lastRunAt).toBeNull();
      expect(rowAfterExpiredRelease.lockToken).toBe(expiredLock!.lockToken);

      // Dos réplicas reales sobre PgBouncer :6432: A pierde lease antes de liberar, B adquiere y completa después
      const multiRaceJobName = `PR36_RELEASE_RACE_${suffix}`;
      let raceAResolveEntered!: () => void;
      const raceAEntered = new Promise<void>((res) => {
        raceAResolveEntered = res;
      });
      let raceARelease!: () => void;
      const raceAGate = new Promise<void>((res) => {
        raceARelease = res;
      });

      const raceRunnerA = new PeriodicJobRunnerService(
        fenceRepoA,
        [
          {
            jobName: multiRaceJobName,
            intervalMs: 3_600_000,
            leaseDurationMs: 5_000,
            async run() {
              raceAResolveEntered();
              await raceAGate;
              return { processedCount: 1, completed: true };
            },
          },
        ],
        { workerId: 'pg-race-A', clock: fenceClock },
      );

      let raceBResolveEntered!: () => void;
      const raceBEntered = new Promise<void>((res) => {
        raceBResolveEntered = res;
      });
      let raceBRelease!: () => void;
      const raceBGate = new Promise<void>((res) => {
        raceBRelease = res;
      });

      const raceRunnerB = new PeriodicJobRunnerService(
        fenceRepoB,
        [
          {
            jobName: multiRaceJobName,
            intervalMs: 3_600_000,
            leaseDurationMs: 30_000,
            async run() {
              raceBResolveEntered();
              await raceBGate;
              return { processedCount: 1, completed: true };
            },
          },
        ],
        { workerId: 'pg-race-B', clock: fenceClock },
      );

      const racePromiseA = raceRunnerA.runDueJobs();
      await raceAEntered;
      fenceClockMs += 6_000;

      const racePromiseB = raceRunnerB.runDueJobs();
      await raceBEntered;
      const pgLockHeldByB = await appPrisma.backgroundJobLock.findUniqueOrThrow({
        where: { jobName: multiRaceJobName },
      });
      expect(pgLockHeldByB.lockedBy).toBe('pg-race-B');

      // Réplica A termina localmente, PG rechaza su liberación y A NO avanza throttling ni toca lock de B
      raceARelease();
      const raceSummaryA = await racePromiseA;
      expect(raceSummaryA.executed).toBe(0);
      expect(raceSummaryA.interrupted).toBe(1);
      const pgLockStillB = await appPrisma.backgroundJobLock.findUniqueOrThrow({
        where: { jobName: multiRaceJobName },
      });
      expect(pgLockStillB.lockedBy).toBe('pg-race-B');
      expect(pgLockStillB.lockToken).toBe(pgLockHeldByB.lockToken);
      expect(pgLockStillB.lastRunAt).toBeNull();

      // Reintento inmediato de A no se salta por throttling local (ve lock_busy de PG)
      const immediateRetryA = await raceRunnerA.runDueJobs();
      expect(immediateRetryA.skippedLockBusy).toBe(1);
      expect(immediateRetryA.skippedNotDue).toBe(0);

      // Réplica B completa normalmente con lease vigente -> marca lastRunAt y activa throttling local
      raceBRelease();
      const raceSummaryB = await racePromiseB;
      expect(raceSummaryB.executed).toBe(1);
      const pgLockCompletedByB = await appPrisma.backgroundJobLock.findUniqueOrThrow({
        where: { jobName: multiRaceJobName },
      });
      expect(pgLockCompletedByB.lockedBy).toBeNull();
      expect(pgLockCompletedByB.lastRunAt).not.toBeNull();
      expect((await raceRunnerB.runDueJobs()).skippedNotDue).toBe(1);
    } finally {
      await mailpit.stop().catch(() => undefined);
    }
  }, 120_000);

  it('PR-3.7 HTTP + PostgreSQL 16 (:6432) + Azurite: afiches sharp/EXIF, foto de perfil PUT/DELETE y CSV BOM sin userId ni CANCELADA', async () => {
    const appUrl = harness.databaseUrl;
    const azurite = await startAzuriteHarness();
    const pr37Cfg: AppConfig = {
      nodeEnv: 'test',
      port: 0,
      databaseUrl: appUrl,
      jwtSecret: 'pgbouncer_pr37_jwt_secret_1234567890',
      qrHmacSecret: 'pgbouncer_pr37_qr_secret_1234567890',
      corsOrigin: true,
      emailFrom: 'ECI MyCampus <no-reply@mycampus.escuelaing.edu.co>',
      allowLocalLogin: true,
      allowLocalRegistration: true,
      outboxWorker: {
        enabled: false,
        pollIntervalMs: 5_000,
        busyPollDelayMs: 250,
        batchSize: 10,
        concurrency: 2,
        leaseDurationMs: 30_000,
        heartbeatIntervalMs: 10_000,
        sendTimeoutMs: 5_000,
        shutdownDrainTimeoutMs: 5_000,
      },
      storage: {
        provider: 'azure',
        localDir: './storage/unused',
        azureConnectionString: azurite.connectionString,
        postersContainer: 'posters',
        avatarsContainer: 'avatars',
        timeoutMs: 10_000,
      },
    };

    const httpApp = await buildApp(pr37Cfg, (logger) => buildContainer(pr37Cfg, logger));
    await httpApp.ready();

    try {
      const organizerId = randomUUID();
      const attendeeOkId = randomUUID();
      const attendeeCancelId = randomUUID();
      const attendeeOkEmail = `asistente.pr37.${randomUUID().slice(0, 8)}@mail.escuelaing.edu.co`;
      const attendeeCancelEmail = `cancelado.pr37.${randomUUID().slice(0, 8)}@mail.escuelaing.edu.co`;

      await appPrisma.user.createMany({
        data: [
          {
            id: organizerId,
            email: `organizador.pr37.${randomUUID().slice(0, 8)}@escuelaing.edu.co`,
            role: 'DOCENTE',
            affiliation: 'PERSONAL',
            isEmailVerified: true,
          },
          {
            id: attendeeOkId,
            email: attendeeOkEmail,
            role: 'ESTUDIANTE',
            affiliation: 'ESTUDIANTE',
            isEmailVerified: true,
          },
          {
            id: attendeeCancelId,
            email: attendeeCancelEmail,
            role: 'ESTUDIANTE',
            affiliation: 'ESTUDIANTE',
            isEmailVerified: true,
          },
        ],
      });
      await appPrisma.userProfile.createMany({
        data: [
          { userId: organizerId, fullName: 'Organizador PR37', habeasDataAcceptedAt: new Date() },
          { userId: attendeeOkId, fullName: '=SUM(1,2)', habeasDataAcceptedAt: new Date() },
          { userId: attendeeCancelId, fullName: 'Asistente Cancelado PR37', habeasDataAcceptedAt: new Date() },
        ],
      });
      await appPrisma.userCapability.create({
        data: { userId: organizerId, capability: 'PUBLICADOR' },
      });

      const building = await appPrisma.building.create({
        data: { code: `P37-${randomUUID().slice(0, 6)}`, name: 'Edificio PR37', universityId: 'ECI' },
      });

      const orgToken = `Bearer ${httpApp.jwt.sign({
        id: organizerId,
        email: `${organizerId}@escuelaing.edu.co`,
        fullName: 'Organizador PR37',
        role: 'DOCENTE',
        permissions: ['PUBLICADOR'],
        tokenVersion: 0,
      })}`;

      // 1. Subir póster con EXIF y validar limpieza + URL válida al crear evento en PostgreSQL
      const posterWithExif = await createRealImageBuffer('jpeg', { width: 80, height: 60, withExif: true });
      const posterMultipart = buildMultipartImagePayload({
        fileBuffer: posterWithExif,
        mimeType: 'image/jpeg',
        filename: 'afiche-secreto.jpg',
      });
      const posterRes = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events/poster-validations',
        headers: { authorization: orgToken, 'content-type': posterMultipart.contentType },
        payload: posterMultipart.payload,
      });
      expect(posterRes.statusCode).toBe(200);
      const posterBody = posterRes.json();
      expect(posterBody.posterUrl).toMatch(new RegExp(`^${azurite.blobEndpoint}/posters/[0-9a-f-]{36}\\.jpg$`));

      const createEvtRes = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/events',
        headers: { authorization: orgToken },
        payload: {
          title: 'Evento Multimedia PR37',
          description: 'Validación integral de afiche y CSV contra PG16 y Azurite.',
          category: 'ACADEMICO',
          buildingId: building.id,
          specificLocation: 'Auditorio P37',
          startTime: '2033-04-10T14:00:00.000Z',
          endTime: '2033-04-10T16:00:00.000Z',
          accessType: 'REGISTRO_PREVIO',
          requiresRegistration: true,
          maxCapacity: 20,
          modality: 'PRESENCIAL',
          asDraft: false,
          imageUrl: posterBody.posterUrl,
        },
      });
      expect(createEvtRes.statusCode).toBe(201);
      const eventId = createEvtRes.json().id as string;

      // 2. PUT y DELETE de foto de perfil contra PG16 + Azurite (reemplazo y limpieza)
      const avatar1 = await createRealImageBuffer('jpeg', { width: 48, height: 48, withExif: true });
      const mp1 = buildMultipartImagePayload({ fileBuffer: avatar1, mimeType: 'image/jpeg', filename: 'a1.jpg' });
      const put1 = await httpApp.inject({
        method: 'PUT',
        url: '/api/v1/users/me/photo',
        headers: { authorization: orgToken, 'content-type': mp1.contentType },
        payload: mp1.payload,
      });
      expect(put1.statusCode).toBe(200);
      const url1 = put1.json().avatarUrl as string;
      expect(put1.json().useMicrosoftPhoto).toBe(false);

      const avatar2 = await createRealImageBuffer('png', { width: 48, height: 48 });
      const mp2 = buildMultipartImagePayload({ fileBuffer: avatar2, mimeType: 'image/png', filename: 'a2.png' });
      const put2 = await httpApp.inject({
        method: 'PUT',
        url: '/api/v1/users/me/photo',
        headers: { authorization: orgToken, 'content-type': mp2.contentType },
        payload: mp2.payload,
      });
      expect(put2.statusCode).toBe(200);
      const url2 = put2.json().avatarUrl as string;
      expect(url2).not.toBe(url1);

      const { BlobServiceClient } = await import('@azure/storage-blob');
      const azClient = BlobServiceClient.fromConnectionString(azurite.connectionString).getContainerClient('avatars');
      expect(await azClient.getBlockBlobClient(url1.split('/').pop()!).exists()).toBe(false);
      expect(await azClient.getBlockBlobClient(url2.split('/').pop()!).exists()).toBe(true);

      const posterBlobData = await BlobServiceClient.fromConnectionString(azurite.connectionString)
        .getContainerClient('posters')
        .getBlockBlobClient((posterBody.posterUrl as string).split('/').pop()!)
        .downloadToBuffer();
      expect((await sharp(posterBlobData).metadata()).exif).toBeUndefined();

      const delRes = await httpApp.inject({
        method: 'DELETE',
        url: '/api/v1/users/me/photo',
        headers: { authorization: orgToken },
      });
      expect(delRes.statusCode).toBe(204);
      expect(await azClient.getBlockBlobClient(url2.split('/').pop()!).exists()).toBe(false);

      const dbProfile = await appPrisma.userProfile.findUniqueOrThrow({ where: { userId: organizerId } });
      expect(dbProfile.avatarUrl).toBeNull();

      // 3. Exportación CSV desde PostgreSQL: BOM UTF-8, sin userId, excluye CANCELADA y neutraliza fórmulas
      await appPrisma.eventRegistration.createMany({
        data: [
          {
            eventId,
            userId: attendeeOkId,
            status: 'CONFIRMADA',
          },
          {
            eventId,
            userId: attendeeCancelId,
            status: 'CANCELADA',
            cancelledAt: new Date(),
          },
        ],
      });

      const exportRes = await httpApp.inject({
        method: 'GET',
        url: `/api/v1/registrations/events/${eventId}/attendees/export`,
        headers: { authorization: orgToken },
      });
      expect(exportRes.statusCode).toBe(200);
      expect(exportRes.body.startsWith('\uFEFFNombre Completo,Correo Institucional,Estado,Fecha de Registro')).toBe(
        true,
      );
      expect(exportRes.body).toContain(`"'=SUM(1,2)",${attendeeOkEmail},CONFIRMADA`);
      expect(exportRes.body).not.toContain('ID Asistente');
      expect(exportRes.body).not.toContain(attendeeOkId);
      expect(exportRes.body).not.toContain(attendeeCancelId);
      expect(exportRes.body).not.toContain('Asistente Cancelado PR37');
      expect(exportRes.body).not.toContain('CANCELADA');

      // 4. Reconciliación periódica de limpieza multimedia en PostgreSQL 16 + Azurite (consulta acotada + multi-réplica)
      const orphanKey1 = `${randomUUID()}.jpg`;
      const orphanKey2 = `${randomUUID()}.png`;
      const alreadyCompletedKey = `${randomUUID()}.webp`;

      await azClient.getBlockBlobClient(orphanKey1).uploadData(Buffer.from('orphan-blob-1'));
      await azClient.getBlockBlobClient(orphanKey2).uploadData(Buffer.from('orphan-blob-2'));
      expect(await azClient.getBlockBlobClient(orphanKey1).exists()).toBe(true);
      expect(await azClient.getBlockBlobClient(orphanKey2).exists()).toBe(true);

      await appPrisma.auditLog.createMany({
        data: [
          {
            actorId: null,
            action: 'MEDIA_BLOB_CLEANUP_PENDING',
            targetEntity: 'MediaBlob',
            targetId: `avatars/${alreadyCompletedKey}`,
            payload: { container: 'avatars', objectKey: alreadyCompletedKey, sourceOperation: 'delete_avatar' },
            ipAddress: 'internal',
            createdAt: new Date(Date.now() - 20_000),
          },
          {
            actorId: null,
            action: 'MEDIA_BLOB_CLEANUP_COMPLETED',
            targetEntity: 'MediaBlob',
            targetId: `avatars/${alreadyCompletedKey}`,
            payload: { container: 'avatars', objectKey: alreadyCompletedKey, existedInStorage: false },
            ipAddress: 'internal',
            createdAt: new Date(Date.now() - 10_000),
          },
          {
            actorId: null,
            action: 'MEDIA_BLOB_CLEANUP_PENDING',
            targetEntity: 'MediaBlob',
            targetId: `avatars/${orphanKey1}`,
            payload: { container: 'avatars', objectKey: orphanKey1, sourceOperation: 'replace_avatar' },
            ipAddress: 'internal',
            createdAt: new Date(Date.now() - 5_000),
          },
          {
            actorId: null,
            action: 'MEDIA_BLOB_CLEANUP_PENDING',
            targetEntity: 'MediaBlob',
            targetId: `avatars/${orphanKey2}`,
            payload: { container: 'avatars', objectKey: orphanKey2, sourceOperation: 'delete_avatar' },
            ipAddress: 'internal',
            createdAt: new Date(Date.now() - 2_000),
          },
        ],
      });

      const directUsersRepo = new PrismaUserProfileRepository(appPrisma);
      // Verificar que la consulta acotada ignora los COMPLETED y respeta estricto LIMIT 1 (FIFO)
      const boundedOne = await directUsersRepo.findPendingMediaBlobCleanups(1);
      expect(boundedOne).toHaveLength(1);
      expect(boundedOne[0]!.objectKey).toBe(orphanKey1);

      const workerCfg: AppConfig = {
        ...pr37Cfg,
        outboxWorker: {
          ...pr37Cfg.outboxWorker!,
          enabled: true,
        },
      };
      const workerLogger = { info: () => {}, warn: () => {}, error: () => {} } as never;
      const workerContainer = buildContainer(workerCfg, workerLogger);
      const workerScheduler = workerContainer.backgroundWorker as InProcessWorkerScheduler;
      expect(workerScheduler.getRegisteredPeriodicJobNames()).toContain('RECONCILE_MEDIA_CLEANUPS');

      // Bloquear desde otra réplica para comprobar exclusión multi-réplica en PostgreSQL real
      const externalLockRepo = new PrismaBackgroundJobLockRepository(appPrisma);
      const acquiredByOther = await externalLockRepo.acquireLock({
        jobName: 'RECONCILE_MEDIA_CLEANUPS',
        workerId: 'other-replica-lock',
        leaseDurationMs: 60_000,
      });
      expect(acquiredByOther).not.toBeNull();
      const skippedSummary = await workerScheduler.runPeriodicJobsOnce({
        force: true,
        jobNames: ['RECONCILE_MEDIA_CLEANUPS'],
      });
      expect(skippedSummary?.skippedLockBusy).toBe(1);
      expect(await azClient.getBlockBlobClient(orphanKey1).exists()).toBe(true);

      await externalLockRepo.releaseLock({
        jobName: 'RECONCILE_MEDIA_CLEANUPS',
        workerId: 'other-replica-lock',
        lockToken: acquiredByOther!.lockToken,
        markCompleted: false,
      });

      // Ejecución recuperadora del scheduler procesa ambos blobs huérfanos reales en Azurite
      const runSummary = await workerScheduler.runPeriodicJobsOnce({
        force: true,
        jobNames: ['RECONCILE_MEDIA_CLEANUPS'],
      });
      expect(runSummary?.executed).toBe(1);
      expect(runSummary?.results[0]?.processedCount).toBe(2);
      expect(await azClient.getBlockBlobClient(orphanKey1).exists()).toBe(false);
      expect(await azClient.getBlockBlobClient(orphanKey2).exists()).toBe(false);
      expect(await directUsersRepo.findPendingMediaBlobCleanups(20)).toEqual([]);

      // Segunda ejecución no vuelve a reprocesar ni duplicar auditorías COMPLETED
      const secondRun = await workerScheduler.runPeriodicJobsOnce({
        force: true,
        jobNames: ['RECONCILE_MEDIA_CLEANUPS'],
      });
      expect(secondRun?.executed).toBe(1);
      expect(secondRun?.results[0]?.processedCount).toBe(0);
      const completedAuditCount = await appPrisma.auditLog.count({
        where: {
          targetEntity: 'MediaBlob',
          action: 'MEDIA_BLOB_CLEANUP_COMPLETED',
          targetId: `avatars/${orphanKey1}`,
        },
      });
      expect(completedAuditCount).toBe(1);

      // 5. Rendimiento SQL real (EXPLAIN ANALYZE BUFFERS) con historial mixto de auditoría (1,500+ filas)
      const noiseAuditRows = Array.from({ length: 1_200 }, (_, i) => ({
        actorId: null,
        action: i % 2 === 0 ? 'USER_LOGIN_MICROSOFT' : 'EVENT_UPDATED',
        targetEntity: i % 2 === 0 ? 'User' : 'Event',
        targetId: `hist-entity-${i}`,
        ipAddress: '127.0.0.1',
      }));
      const completedMediaHistoryRows = Array.from({ length: 300 }, (_, i) => {
        const key = `${randomUUID()}.jpg`;
        const ts = new Date(Date.now() - 120_000 + i * 100);
        return [
          {
            actorId: null,
            action: 'MEDIA_BLOB_CLEANUP_PENDING',
            targetEntity: 'MediaBlob',
            targetId: `avatars/${key}`,
            payload: { container: 'avatars', objectKey: key, sourceOperation: 'replace_avatar' },
            ipAddress: 'internal',
            createdAt: ts,
          },
          {
            actorId: null,
            action: 'MEDIA_BLOB_CLEANUP_COMPLETED',
            targetEntity: 'MediaBlob',
            targetId: `avatars/${key}`,
            payload: { container: 'avatars', objectKey: key, existedInStorage: true },
            ipAddress: 'internal',
            createdAt: new Date(ts.getTime() + 50),
          },
        ];
      }).flat();
      await appPrisma.auditLog.createMany({ data: [...noiseAuditRows, ...completedMediaHistoryRows] });

      const explainRows = await appPrisma.$queryRaw<Array<{ 'QUERY PLAN': string }>>`
        EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
        SELECT pending.target_id, pending.payload, pending.created_at
        FROM (
          SELECT DISTINCT ON (p.target_id)
            p.target_id,
            p.payload,
            p.created_at
          FROM auth_schema.audit_logs AS p
          WHERE p.target_entity = 'MediaBlob'
            AND p.action = 'MEDIA_BLOB_CLEANUP_PENDING'
            AND NOT EXISTS (
              SELECT 1
              FROM auth_schema.audit_logs AS c
              WHERE c.target_entity = 'MediaBlob'
                AND c.action = 'MEDIA_BLOB_CLEANUP_COMPLETED'
                AND c.target_id = p.target_id
                AND c.created_at >= p.created_at
            )
          ORDER BY p.target_id, p.created_at ASC
        ) AS pending
        ORDER BY pending.created_at ASC
        LIMIT 20
      `;
      const explainPlanText = explainRows.map((r: { 'QUERY PLAN': string }) => r['QUERY PLAN']).join('\n');
      expect(explainPlanText).toContain('audit_logs_target_entity_target_id_idx');
      expect(explainPlanText).toContain('Limit');
      console.info('=== EXPLAIN findPendingMediaBlobCleanups ===\n' + explainPlanText);

      // 6. Renovación de lease y fencing token real contra PG16 + PgBouncer (:6432) + Azurite
      const slowBlobKeys = [`${randomUUID()}.jpg`, `${randomUUID()}.jpg`, `${randomUUID()}.jpg`];
      for (const k of slowBlobKeys) {
        await azClient.getBlockBlobClient(k).uploadData(Buffer.from(`pg-lease-${k}`));
        await appPrisma.auditLog.create({
          data: {
            actorId: null,
            action: 'MEDIA_BLOB_CLEANUP_PENDING',
            targetEntity: 'MediaBlob',
            targetId: `avatars/${k}`,
            payload: { container: 'avatars', objectKey: k, sourceOperation: 'replace_avatar' },
            ipAddress: 'internal',
          },
        });
      }

      const realAzAdapter = new AzureBlobStorageAdapter({
        connectionString: azurite.connectionString,
        postersContainer: 'posters',
        avatarsContainer: 'avatars',
        timeoutMs: 10_000,
        logger: workerLogger,
      });
      const baseDelete = realAzAdapter.delete.bind(realAzAdapter);
      const slowSpy = {
        delete: async (c: 'posters' | 'avatars', k: string, s?: AbortSignal) => {
          await new Promise((r) => setTimeout(r, 150));
          return baseDelete(c, k, s);
        },
        upload: realAzAdapter.upload.bind(realAzAdapter),
        exists: realAzAdapter.exists.bind(realAzAdapter),
        download: realAzAdapter.download.bind(realAzAdapter),
        resolveManagedObject: realAzAdapter.resolveManagedObject.bind(realAzAdapter),
      };
      const slowUsersService = new UsersServiceImpl(
        directUsersRepo,
        new Argon2PasswordHasher(),
        workerLogger,
        { blobStorage: slowSpy },
      );

      let pgRenewCount = 0;
      const slowLeaseMs = 300;
      const makeSlowJobDef = (): PeriodicJobDefinition[] => [
        {
          jobName: 'RECONCILE_MEDIA_CLEANUPS_PG_LEASE',
          intervalMs: 300_000,
          leaseDurationMs: slowLeaseMs,
          async run(context) {
            const wrappedRenew = async () => {
              pgRenewCount += 1;
              return context.renewLease();
            };
            const res = await slowUsersService.reconcilePendingMediaCleanups(20, {
              signal: context.signal,
              stopSignal: context.stopSignal,
              renewLease: wrappedRenew,
              leaseDurationMs: slowLeaseMs,
            });
            return {
              processedCount: res.cleanedCount,
              completed: res.completed,
              ...(res.interruptedReason ? { interruptedReason: res.interruptedReason } : {}),
            };
          },
        },
      ];

      const pgLockRepo = new PrismaBackgroundJobLockRepository(appPrisma);
      const pgRunnerA = new PeriodicJobRunnerService(pgLockRepo, makeSlowJobDef(), {
        workerId: 'pg-media-lease-A',
      });
      const pgRunnerB = new PeriodicJobRunnerService(pgLockRepo, makeSlowJobDef(), {
        workerId: 'pg-media-lease-B',
      });

      const pgRunA = pgRunnerA.runDueJobs({ force: true });
      await new Promise((r) => setTimeout(r, 320)); // > 300ms lease inicial -> sigue bloqueado por renovación
      const pgRunB = await pgRunnerB.runDueJobs({ force: true });
      expect(pgRunB.skippedLockBusy).toBe(1);
      expect(pgRunB.executed).toBe(0);

      const pgSummaryA = await pgRunA;
      expect(pgRenewCount).toBeGreaterThanOrEqual(2);
      expect(pgSummaryA.executed).toBe(1);
      expect(pgSummaryA.results[0]?.processedCount).toBe(3);

      await workerContainer.dispose().catch(() => undefined);
    } finally {
      await httpApp.close().catch(() => undefined);
      await azurite.stop().catch(() => undefined);
    }
  }, 120_000);

  it('PR-3.8 HTTP + PostgreSQL 16 (:6432): moderación externa <=2s sin PII, Circuit Breaker, edición D-51 y soft-hide auditable', async () => {
    const receivedPayloads: Array<Record<string, unknown>> = [];
    let mockMode: 'normal' | 'hang' | 'fail' = 'normal';

    const modServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        if (mockMode === 'hang') {
          // Simula proveedor lento que supera el tope de 2s sin responder a tiempo
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ allowed: true }));
            }
          }, 2_600).unref();
          return;
        }
        if (mockMode === 'fail') {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unavailable' }));
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        receivedPayloads.push(parsed);
        const text = String(parsed['text'] ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            allowed: !text.toLowerCase().includes('prohibido-externo'),
            reason: text.toLowerCase().includes('prohibido-externo') ? 'Política externa' : undefined,
          }),
        );
      });
    });

    await new Promise<void>((resolve) => modServer.listen(0, '127.0.0.1', () => resolve()));
    const address = modServer.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    const appUrl = harness.databaseUrl;
    const pr38Cfg: AppConfig = {
      nodeEnv: 'test',
      port: 0,
      databaseUrl: appUrl,
      jwtSecret: 'pgbouncer_pr38_jwt_secret_1234567890',
      qrHmacSecret: 'pgbouncer_pr38_qr_secret_1234567890',
      corsOrigin: true,
      emailFrom: 'ECI MyCampus <no-reply@mycampus.escuelaing.edu.co>',
      allowLocalLogin: true,
      allowLocalRegistration: true,
      textModeration: {
        apiUrl: `http://127.0.0.1:${port}/moderate`,
        apiKey: 'pr38-test-key',
        timeoutMs: 800,
        circuitBreakerFailureThreshold: 2,
        circuitBreakerResetTimeoutMs: 1_500,
        circuitBreakerHalfOpenSuccesses: 1,
      },
    };

    const httpApp = await buildApp(pr38Cfg, (logger) => buildContainer(pr38Cfg, logger));
    await httpApp.ready();

    try {
      const organizerId = randomUUID();
      const authorId = randomUUID();
      const otherAttendeeId = randomUUID();
      const approverId = randomUUID();
      const pureAdminId = randomUUID();

      await appPrisma.user.createMany({
        data: [
          { id: organizerId, email: `org.pr38.${randomUUID().slice(0, 6)}@escuelaing.edu.co`, role: 'DOCENTE', affiliation: 'PERSONAL', isEmailVerified: true },
          { id: authorId, email: `author.pr38.${randomUUID().slice(0, 6)}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
          { id: otherAttendeeId, email: `other.pr38.${randomUUID().slice(0, 6)}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
          { id: approverId, email: `approver.pr38.${randomUUID().slice(0, 6)}@escuelaing.edu.co`, role: 'MODERADOR', affiliation: 'PERSONAL', isEmailVerified: true },
          { id: pureAdminId, email: `admin.pr38.${randomUUID().slice(0, 6)}@escuelaing.edu.co`, role: 'ADMIN', affiliation: 'PERSONAL', isEmailVerified: true },
        ],
      });
      await appPrisma.userProfile.createMany({
        data: [
          { userId: organizerId, fullName: 'Organizador PR38', habeasDataAcceptedAt: new Date() },
          { userId: authorId, fullName: 'Autor Pregunta PR38', habeasDataAcceptedAt: new Date() },
          { userId: otherAttendeeId, fullName: 'Otro Inscrito PR38', habeasDataAcceptedAt: new Date() },
          { userId: approverId, fullName: 'Aprobador PR38', habeasDataAcceptedAt: new Date() },
          { userId: pureAdminId, fullName: 'Admin PR38', habeasDataAcceptedAt: new Date() },
        ],
      });
      await appPrisma.userCapability.createMany({
        data: [
          { userId: organizerId, capability: 'PUBLICADOR' },
          { userId: approverId, capability: 'APROBADOR' },
          { userId: pureAdminId, capability: 'ADMINISTRADOR' },
        ],
      });

      const building = await appPrisma.building.create({
        data: { code: `P38-${randomUUID().slice(0, 6)}`, name: 'Edificio PR38', universityId: 'ECI' },
      });
      const startPr38 = new Date('2033-05-10T14:00:00.000Z');
      const endPr38 = new Date('2033-05-10T16:00:00.000Z');
      const event = await appPrisma.event.create({
        data: {
          title: 'Seminario PR38 QA',
          description: 'Pruebas reales Q&A con PgBouncer y moderación externa.',
          category: 'ACADEMICO',
          buildingId: building.id,
          specificLocation: 'Salón P38',
          startTime: startPr38,
          endTime: endPr38,
          originalEndTime: endPr38,
          accessType: 'REGISTRO_PREVIO',
          requiresRegistration: true,
          maxCapacity: 30,
          availableCapacity: 28,
          modality: 'PRESENCIAL',
          status: 'PUBLICADO',
          organizerId,
          organizerName: 'Organizador PR38',
        },
      });
      await appPrisma.eventRegistration.createMany({
        data: [
          { eventId: event.id, userId: authorId, status: 'CONFIRMADA' },
          { eventId: event.id, userId: otherAttendeeId, status: 'CONFIRMADA' },
        ],
      });

      const signFor = (id: string, role: string, permissions: string[]) =>
        `Bearer ${httpApp.jwt.sign({
          id,
          email: `${id}@escuelaing.edu.co`,
          fullName: `User ${id}`,
          role,
          permissions,
          tokenVersion: 0,
        })}`;

      const orgToken = signFor(organizerId, 'DOCENTE', ['PUBLICADOR']);
      const authorToken = signFor(authorId, 'ESTUDIANTE', []);
      const approverToken = signFor(approverId, 'MODERADOR', ['APROBADOR']);
      const adminToken = signFor(pureAdminId, 'ADMIN', ['ADMINISTRADOR']);

      // 1. Pregunta con PII se sanea antes de llegar al servidor HTTP externo
      const askWithPii = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/qa/events/${event.id}/questions`,
        headers: { authorization: authorToken },
        payload: { question: '¿Escribo a secreto.test@mail.escuelaing.edu.co o +57 310 999 8888 por certificado?' },
      });
      expect(askWithPii.statusCode).toBe(201);
      const qId = askWithPii.json().id as string;
      expect(receivedPayloads).toHaveLength(1);
      expect(String(receivedPayloads[0]!['text'])).not.toContain('secreto.test@mail.escuelaing.edu.co');
      expect(String(receivedPayloads[0]!['text'])).not.toContain('310 999 8888');
      expect(String(receivedPayloads[0]!['text'])).toContain('[redacted-email]');
      expect(String(receivedPayloads[0]!['text'])).toContain('[redacted-phone]');

      // 1B. PII combinada (nombre + dirección física + documento sin etiqueta + credencial) se anonimiza antes del envío HTTP
      const askCombinedPii = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/qa/events/${event.id}/questions`,
        headers: { authorization: authorToken },
        payload: {
          question:
            'Soy María Fernanda Gómez, vivo en Calle 85 # 12-40 Apto 302, doc sin etiqueta 1020345678, clave=ClavePrivada2026.',
        },
      });
      expect(askCombinedPii.statusCode).toBe(201);
      expect(receivedPayloads).toHaveLength(2);
      const combinedSentText = String(receivedPayloads[1]!['text']);
      expect(combinedSentText).not.toContain('María Fernanda Gómez');
      expect(combinedSentText).not.toContain('Calle 85 # 12-40');
      expect(combinedSentText).not.toContain('Apto 302');
      expect(combinedSentText).not.toContain('1020345678');
      expect(combinedSentText).not.toContain('ClavePrivada2026');
      expect(combinedSentText).toContain('[redacted-name]');
      expect(combinedSentText).toContain('[redacted-address]');
      expect(combinedSentText).toContain('[redacted-document]');
      expect(combinedSentText).toContain('[redacted-token]');

      // 1C. Fail-closed ante evasión u ofuscación: NO transmite al proveedor HTTP y aplica fallback es-CO
      const askObfuscatedClean = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/qa/events/${event.id}/questions`,
        headers: { authorization: authorToken },
        payload: { question: 'Preguntar por Ιv\u200Bаn sobre certificado de asistencia' },
      });
      expect(askObfuscatedClean.statusCode).toBe(201);
      expect(receivedPayloads).toHaveLength(2);

      const askObfuscatedOffensive = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/qa/events/${event.id}/questions`,
        headers: { authorization: authorToken },
        payload: { question: 'Preguntar por Ιv\u200Bаn que es un malparido' },
      });
      expect(askObfuscatedOffensive.statusCode).toBe(400);
      expect(receivedPayloads).toHaveLength(2);

      // 1D. Nombres desconocidos en minúsculas/mayúsculas/compuestos sin etiquetas -> fail-closed (0 llamadas HTTP externas)
      for (const uncertainQuestion of [
        'yurley acosta necesita información sobre el evento',
        'YURLEY ACOSTA PREGUNTA POR EL EVENTO',
        'dayana katherine ballesteros quiere confirmar el horario',
        'María de los Ángeles Niño Zambrano preguntó por el salón',
      ]) {
        const res = await httpApp.inject({
          method: 'POST',
          url: `/api/v1/qa/events/${event.id}/questions`,
          headers: { authorization: authorToken },
          payload: { question: uncertainQuestion },
        });
        expect(res.statusCode).toBe(201);
      }
      const askUncertainOffensive = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/qa/events/${event.id}/questions`,
        headers: { authorization: authorToken },
        payload: { question: 'yurley acosta es un malparido' },
      });
      expect(askUncertainOffensive.statusCode).toBe(400);
      expect(receivedPayloads).toHaveLength(2);

      // 2. Proveedor lento/colgado > timeout activa Circuit Breaker y fallback léxico es-CO
      mockMode = 'hang';
      const askHangClean = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/qa/events/${event.id}/questions`,
        headers: { authorization: authorToken },
        payload: { question: '¿El laboratorio cuenta con toma eléctrica?' },
      });
      expect(askHangClean.statusCode).toBe(201);

      const askHangOffensive = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/qa/events/${event.id}/questions`,
        headers: { authorization: authorToken },
        payload: { question: 'Organización malparido y gonorrea' },
      });
      expect(askHangOffensive.statusCode).toBe(400);

      // 3. Concurrencia sobre POST .../answer: una confirma (200) y la segunda recibe 409 Conflict
      mockMode = 'normal';
      await new Promise((r) => setTimeout(r, 1_550)); // Permite recuperación HALF_OPEN -> CLOSED
      const [ans1, ans2] = await Promise.all([
        httpApp.inject({
          method: 'POST',
          url: `/api/v1/qa/questions/${qId}/answer`,
          headers: { authorization: orgToken },
          payload: { answer: 'Respuesta inicial en bloque B.' },
        }),
        httpApp.inject({
          method: 'POST',
          url: `/api/v1/qa/questions/${qId}/answer`,
          headers: { authorization: orgToken },
          payload: { answer: 'Segunda respuesta simultánea.' },
        }),
      ]);
      expect([ans1.statusCode, ans2.statusCode].sort()).toEqual([200, 409]);

      // 4. PATCH .../answer actualiza isEdited=true y notifica ÚNICAMENTE a authorId (0 avisos al otro inscrito)
      const editRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/qa/questions/${qId}/answer`,
        headers: { authorization: orgToken },
        payload: { answer: 'Corrección: el taller será en el auditorio C.' },
      });
      expect(editRes.statusCode).toBe(200);
      expect(editRes.json()).toMatchObject({
        id: qId,
        answer: 'Corrección: el taller será en el auditorio C.',
        isEdited: true,
      });

      const editedNotifsAuthor = await appPrisma.inAppNotification.findMany({
        where: { userId: authorId, type: 'QA_ANSWER_EDITED' },
      });
      const editedNotifsOther = await appPrisma.inAppNotification.findMany({
        where: { userId: otherAttendeeId, type: 'QA_ANSWER_EDITED' },
      });
      expect(editedNotifsAuthor).toHaveLength(1);
      expect(editedNotifsOther).toHaveLength(0);

      // 5. Soft-hide: ADMIN puro -> 403, APROBADOR -> 200 conserva fila + AuditLog, luego restaura
      const adminHideRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/qa/questions/${qId}/visibility`,
        headers: { authorization: adminToken },
        payload: { hidden: true, reason: 'Intento sin capacidad APROBADOR' },
      });
      expect(adminHideRes.statusCode).toBe(403);

      // Prueba real de rollback ACID en PostgreSQL 16 + PgBouncer (:6432):
      // si falla QA_QUESTION_VISIBILITY_CHANGED en auth_schema.audit_logs, revierte event_questions intacto
      const ddlPrisma = harness.createDirectPrismaClient('migrator');
      try {
        await ddlPrisma.$executeRawUnsafe(`
          CREATE OR REPLACE FUNCTION auth_schema.fail_qa_visibility_audit_for_test()
          RETURNS TRIGGER AS $$
          BEGIN
            IF NEW.action = 'QA_QUESTION_VISIBILITY_CHANGED' THEN
              RAISE EXCEPTION 'simulated_qa_visibility_audit_failure';
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
        `);
        await ddlPrisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS trg_fail_qa_visibility_audit ON auth_schema.audit_logs`,
        );
        await ddlPrisma.$executeRawUnsafe(`
          CREATE TRIGGER trg_fail_qa_visibility_audit
          BEFORE INSERT ON auth_schema.audit_logs
          FOR EACH ROW EXECUTE FUNCTION auth_schema.fail_qa_visibility_audit_for_test()
        `);
        try {
          const failedAuditHide = await httpApp.inject({
            method: 'PATCH',
            url: `/api/v1/qa/questions/${qId}/visibility`,
            headers: { authorization: approverToken },
            payload: { hidden: true, reason: 'Debe revertirse al fallar auditoría' },
          });
          expect(failedAuditHide.statusCode).toBe(500);
        } finally {
          await ddlPrisma.$executeRawUnsafe(
            `DROP TRIGGER IF EXISTS trg_fail_qa_visibility_audit ON auth_schema.audit_logs`,
          );
          await ddlPrisma.$executeRawUnsafe(
            `DROP FUNCTION IF EXISTS auth_schema.fail_qa_visibility_audit_for_test()`,
          );
        }
      } finally {
        await ddlPrisma.$disconnect().catch(() => undefined);
      }

      const rowAfterAuditFailure = await appPrisma.eventQuestion.findUnique({ where: { id: qId } });
      expect(rowAfterAuditFailure?.isPublic).toBe(true);
      expect(rowAfterAuditFailure?.moderationReason).toBeNull();
      expect(rowAfterAuditFailure?.moderatedBy).toBeNull();
      expect(rowAfterAuditFailure?.moderatedAt).toBeNull();
      const auditsAfterFailure = await appPrisma.auditLog.findMany({
        where: { action: 'QA_QUESTION_VISIBILITY_CHANGED', targetId: qId },
      });
      expect(auditsAfterFailure).toHaveLength(0);

      const approverHideRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/qa/questions/${qId}/visibility`,
        headers: { authorization: approverToken },
        payload: { hidden: true, reason: 'Exposición pública de datos personales' },
      });
      expect(approverHideRes.statusCode).toBe(200);
      expect(approverHideRes.json().isHidden).toBe(true);

      const persistedRow = await appPrisma.eventQuestion.findUnique({ where: { id: qId } });
      expect(persistedRow).not.toBeNull();
      expect(persistedRow?.isPublic).toBe(false);
      expect(persistedRow?.moderatedBy).toBe(approverId);

      const visibilityAudit = await appPrisma.auditLog.findFirst({
        where: { action: 'QA_QUESTION_VISIBILITY_CHANGED', targetId: qId },
      });
      expect(visibilityAudit).not.toBeNull();

      const restoreRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/qa/questions/${qId}/visibility`,
        headers: { authorization: orgToken },
        payload: { hidden: false },
      });
      expect(restoreRes.statusCode).toBe(200);
      expect(restoreRes.json().isHidden).toBe(false);

      // 6. Concurrencia real en PostgreSQL 16 + PgBouncer (:6432): serialización FOR UPDATE y cadena de auditoría
      // 6A. Bloqueo explícito FOR UPDATE mantenido por Tx A: HTTP PATCH /visibility debe esperar al COMMIT de Tx A
      // y leer el estado posterior confirmado por Tx A (previousHidden: true -> isHidden: false)
      const baselineAudits = await appPrisma.auditLog.findMany({
        where: { action: 'QA_QUESTION_VISIBILITY_CHANGED', targetId: qId },
        select: { id: true },
      });
      const baselineIds = new Set(baselineAudits.map((a) => a.id));

      let markLockAcquired!: () => void;
      const lockAcquiredPromise = new Promise<void>((res) => {
        markLockAcquired = res;
      });
      let lockReleasedAt = 0;

      const holderTxPromise = appPrisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM "events_schema"."event_questions" WHERE id = ${qId} FOR UPDATE
        `;
        markLockAcquired();
        await new Promise((r) => setTimeout(r, 180));
        await tx.eventQuestion.update({
          where: { id: qId },
          data: {
            isPublic: false,
            moderationReason: 'Bloqueo FOR UPDATE Tx A',
            moderatedBy: approverId,
            moderatedAt: new Date(),
          },
        });
        lockReleasedAt = Date.now();
      });

      await lockAcquiredPromise;
      const contenderStartedAt = Date.now();
      const [_, contendedRestoreRes] = await Promise.all([
        holderTxPromise,
        httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/qa/questions/${qId}/visibility`,
          headers: { authorization: orgToken },
          payload: { hidden: false },
        }),
      ]);
      const contenderFinishedAt = Date.now();
      expect(contendedRestoreRes.statusCode).toBe(200);
      expect(contendedRestoreRes.json().isHidden).toBe(false);
      expect(contenderFinishedAt).toBeGreaterThanOrEqual(lockReleasedAt);
      expect(contenderFinishedAt - contenderStartedAt).toBeGreaterThanOrEqual(140);

      const postHoldAudits = await appPrisma.auditLog.findMany({
        where: {
          action: 'QA_QUESTION_VISIBILITY_CHANGED',
          targetId: qId,
          id: { notIn: [...baselineIds] },
        },
      });
      expect(postHoldAudits).toHaveLength(1);
      expect(postHoldAudits[0]?.payload).toMatchObject({
        eventId: event.id,
        previousHidden: true,
        isHidden: false,
      });

      // 6B. Dos operaciones HTTP simultáneas sobre la misma pregunta visible (APROBADOR oculta vs Organizador restaura):
      // ambas confirman serializadas y sus auditorías forman una cadena coherente hasta el estado final en BD.
      const beforeRaceIds = new Set(
        (
          await appPrisma.auditLog.findMany({
            where: { action: 'QA_QUESTION_VISIBILITY_CHANGED', targetId: qId },
            select: { id: true },
          })
        ).map((a) => a.id),
      );

      const [concurrentHide, concurrentRestore] = await Promise.all([
        httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/qa/questions/${qId}/visibility`,
          headers: { authorization: approverToken },
          payload: { hidden: true, reason: 'Ocultamiento concurrente PR38' },
        }),
        httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/qa/questions/${qId}/visibility`,
          headers: { authorization: orgToken },
          payload: { hidden: false },
        }),
      ]);
      expect(concurrentHide.statusCode).toBe(200);
      expect(concurrentRestore.statusCode).toBe(200);

      const afterRaceRow = await appPrisma.eventQuestion.findUnique({ where: { id: qId } });
      expect(afterRaceRow).not.toBeNull();
      const raceAudits = await appPrisma.auditLog.findMany({
        where: {
          action: 'QA_QUESTION_VISIBILITY_CHANGED',
          targetId: qId,
          id: { notIn: [...beforeRaceIds] },
        },
      });
      expect(raceAudits).toHaveLength(2);

      const payloads = raceAudits.map(
        (row) => row.payload as { isHidden: boolean; previousHidden: boolean; reason?: string },
      );
      const hideAuditPayload = payloads.find((p) => p.isHidden === true);
      const restoreAuditPayload = payloads.find((p) => p.isHidden === false);
      expect(hideAuditPayload).toBeDefined();
      expect(restoreAuditPayload).toBeDefined();

      if (afterRaceRow!.isPublic) {
        // Ganó hide (false -> true), luego ejecutó restore (true -> false)
        expect(hideAuditPayload).toMatchObject({
          previousHidden: false,
          isHidden: true,
          reason: 'Ocultamiento concurrente PR38',
        });
        expect(restoreAuditPayload).toMatchObject({
          previousHidden: true,
          isHidden: false,
        });
      } else {
        // Ganó restore (false -> false), luego ejecutó hide (false -> true)
        expect(restoreAuditPayload).toMatchObject({
          previousHidden: false,
          isHidden: false,
        });
        expect(hideAuditPayload).toMatchObject({
          previousHidden: false,
          isHidden: true,
          reason: 'Ocultamiento concurrente PR38',
        });
      }
    } finally {
      await httpApp.close().catch(() => undefined);
      await new Promise<void>((resolve) => modServer.close(() => resolve()));
    }
  }, 120_000);

  it('PR-3.9 HTTP + PostgreSQL 16 (:6432): exporta .ics RFC 5545 America/Bogota, dirección configurable, STATUS:CANCELLED y 400 en :id inválido', async () => {
    const organizerId = randomUUID();
    const studentId = randomUUID();

    await appPrisma.user.createMany({
      data: [
        { id: organizerId, email: `org.pr39.${randomUUID().slice(0, 6)}@escuelaing.edu.co`, role: 'DOCENTE', affiliation: 'PERSONAL', isEmailVerified: true },
        { id: studentId, email: `est.pr39.${randomUUID().slice(0, 6)}@mail.escuelaing.edu.co`, role: 'ESTUDIANTE', affiliation: 'ESTUDIANTE', isEmailVerified: true },
      ],
    });
    await appPrisma.userProfile.createMany({
      data: [
        { userId: organizerId, fullName: 'Organizador PR39', habeasDataAcceptedAt: new Date() },
        { userId: studentId, fullName: 'Estudiante PR39', habeasDataAcceptedAt: new Date() },
      ],
    });
    await appPrisma.userCapability.create({
      data: { userId: organizerId, capability: 'PUBLICADOR' },
    });

    const building = await appPrisma.building.create({
      data: { code: `P39-${randomUUID().slice(0, 6)}`, name: 'Edificio PR39', universityId: 'ECI' },
    });
    const eventStart = new Date('2034-03-10T23:30:00.000Z'); // 18:30:00 America/Bogota
    const eventEnd = new Date('2034-03-11T02:15:00.000Z'); // 21:15:00 del 2034-03-10 en America/Bogota
    const event = await appPrisma.event.create({
      data: {
        title: 'Simposio RFC 5545; Bogotá, IA & Cultura 🚀',
        description:
          'Primera línea con punto y coma; coma, barra \\ invertida.\nSegunda línea extensa para comprobar line folding RFC 5545 de 75 octetos UTF-8 sin pérdida.',
        category: 'ACADEMICO',
        buildingId: building.id,
        specificLocation: 'Auditorio P39',
        startTime: eventStart,
        endTime: eventEnd,
        originalEndTime: eventEnd,
        accessType: 'LIBRE',
        requiresRegistration: false,
        modality: 'PRESENCIAL',
        status: 'PUBLICADO',
        organizerId,
        organizerName: 'Comité; PR39',
      },
    });

    const runtimeConfig = loadConfig({
      NODE_ENV: 'test',
      PORT: '4000',
      DATABASE_URL: harness.databaseUrl,
      JWT_SECRET: 'pgbouncer_pr39_jwt_secret_1234567890',
      QR_HMAC_SECRET: 'pgbouncer_pr39_qr_secret_1234567890',
      EMAIL_FROM: 'ECI Calendario <agenda@mi-campus.test>',
      PUBLIC_WEB_URL: 'https://campus.mi-campus.test',
      CAMPUS_ADDRESS: 'Kilómetro 14 Sede Campus PR39',
      OUTBOX_WORKER_ENABLED: 'false',
    });

    const httpApp = await buildApp(runtimeConfig, (logger) => buildContainer(runtimeConfig, logger));
    await httpApp.ready();
    try {
      const signFor = (id: string, role: string, permissions: string[]) =>
        `Bearer ${httpApp.jwt.sign({
          id,
          email: `${id}@escuelaing.edu.co`,
          fullName: `User ${id}`,
          role,
          permissions,
          tokenVersion: 0,
        })}`;

      const orgToken = signFor(organizerId, 'DOCENTE', ['PUBLICADOR']);
      const studentToken = signFor(studentId, 'ESTUDIANTE', []);

      // 1. :id inválido rechazado con 400 antes del servicio
      for (const badId of ['no-es-uuid', '12345678-1234-1234-1234-123456789012']) {
        const badRes = await httpApp.inject({
          method: 'GET',
          url: `/api/v1/events/${badId}/calendar.ics`,
          headers: { authorization: studentToken },
        });
        expect(badRes.statusCode).toBe(400);
      }

      // 2. Evento publicado -> .ics RFC 5545 válido con VTIMEZONE America/Bogota, folding <= 75B y dirección configurable
      const okIcsRes = await httpApp.inject({
        method: 'GET',
        url: `/api/v1/events/${event.id}/calendar.ics`,
        headers: { authorization: studentToken },
      });
      expect(okIcsRes.statusCode).toBe(200);
      expect(okIcsRes.headers['content-type']).toContain('text/calendar');
      expect(okIcsRes.headers['content-disposition']).toBe(`attachment; filename="evento_${event.id}.ics"`);

      const rawBody = okIcsRes.body;
      expect(rawBody.endsWith('\r\n')).toBe(true);
      for (const physicalLine of rawBody.slice(0, -2).split('\r\n')) {
        expect(Buffer.byteLength(physicalLine, 'utf8')).toBeLessThanOrEqual(75);
      }
      const unfolded = rawBody.replace(/\r\n[ \t]/g, '');
      expect(unfolded).toContain('BEGIN:VTIMEZONE');
      expect(unfolded).toContain('TZID:America/Bogota');
      expect(unfolded).toContain('TZOFFSETFROM:-0500');
      expect(unfolded).toContain('TZOFFSETTO:-0500');
      expect(unfolded).toContain('DTSTART;TZID=America/Bogota:20340310T183000');
      expect(unfolded).toContain('DTEND;TZID=America/Bogota:20340310T211500');
      expect(unfolded).toContain('STATUS:CONFIRMED');
      expect(unfolded).toContain('SEQUENCE:0');
      expect(unfolded).toContain(`LOCATION:${building.id} - Auditorio P39\\, Kilómetro 14 Sede Campus PR39`);
      expect(unfolded).toContain('ORGANIZER;CN="Comité; PR39":mailto:agenda@mi-campus.test');
      expect(unfolded).toContain(`UID:${event.id}@campus.mi-campus.test`);
      expect(unfolded).toContain(`URL:https://campus.mi-campus.test/eventos/${event.id}`);
      expect(unfolded).toContain('SUMMARY:Simposio RFC 5545\\; Bogotá\\, IA & Cultura 🚀');
      expect(unfolded).toContain(
        'DESCRIPTION:Primera línea con punto y coma\\; coma\\, barra \\\\ invertida.\\nSegunda línea extensa para comprobar line folding RFC 5545 de 75 octetos UTF-8 sin pérdida.',
      );

      // 3. Cancelación real en PostgreSQL 16 -> calendar.ics emite STATUS:CANCELLED
      const cancelRes = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/events/${event.id}/cancel`,
        headers: { authorization: orgToken },
        payload: { reason: 'Suspensión operativa verificada en PR-3.9' },
      });
      expect(cancelRes.statusCode).toBe(200);

      const cancelledIcsRes = await httpApp.inject({
        method: 'GET',
        url: `/api/v1/events/${event.id}/calendar.ics`,
        headers: { authorization: orgToken },
      });
      expect(cancelledIcsRes.statusCode).toBe(200);
      const cancelledUnfolded = cancelledIcsRes.body.replace(/\r\n[ \t]/g, '');
      expect(cancelledUnfolded).toContain('STATUS:CANCELLED');
      expect(cancelledUnfolded).toContain('SEQUENCE:1');
    } finally {
      await httpApp.close().catch(() => undefined);
    }
  }, 60_000);

  it('PR-3.10: seed idempotente, coordenadas reales vs null en map/pins, navegación persistente en PG y CRUD admin sports vía PgBouncer :6432', async () => {
    // 1. Ejecutar seedDatabase dos veces sobre PgBouncer (:6432) y verificar idempotencia + catálogo + BE-08
    await seedDatabase(appPrisma);

    const snapshotCounts = async () => ({
      buildings: await appPrisma.building.count(),
      places: await appPrisma.campusPlace.count(),
      services: await appPrisma.campusService.count(),
      sports: await appPrisma.sportsFacility.count(),
      faculties: await appPrisma.faculty.count(),
      programs: await appPrisma.academicProgram.count(),
      navNodes: await appPrisma.navigationNode.count(),
      navEdges: await appPrisma.navigationEdge.count(),
    });
    const firstCounts = await snapshotCounts();

    // Edificios BLQ-J/K/L y escenarios CAN-MUL/GIM-CEN permanecen en null (BE-08) sin coordenadas inventadas
    const blqK = await appPrisma.building.findUniqueOrThrow({ where: { code: 'BLQ-K' } });
    const blqL = await appPrisma.building.findUniqueOrThrow({ where: { code: 'BLQ-L' } });
    const canMul = await appPrisma.sportsFacility.findUniqueOrThrow({ where: { code: 'CAN-MUL' } });
    const gimCen = await appPrisma.sportsFacility.findUniqueOrThrow({ where: { code: 'GIM-CEN' } });
    expect(blqK.latitude).toBeNull();
    expect(blqK.longitude).toBeNull();
    expect(blqL.latitude).toBeNull();
    expect(blqL.longitude).toBeNull();
    expect(canMul.latitude).toBeNull();
    expect(canMul.longitude).toBeNull();
    expect(gimCen.latitude).toBeNull();
    expect(gimCen.longitude).toBeNull();

    // Si un administrador ubica BLQ-J manualmente, un re-seed no sobrescribe esas coordenadas
    await appPrisma.building.update({
      where: { code: 'BLQ-J' },
      data: { latitude: 4.7795, longitude: -74.0415 },
    });

    await seedDatabase(appPrisma);
    expect(await snapshotCounts()).toEqual(firstCounts);

    const blqJAfter = await appPrisma.building.findUniqueOrThrow({ where: { code: 'BLQ-J' } });
    expect(blqJAfter).toMatchObject({ latitude: 4.7795, longitude: -74.0415 });
    // Restaurar BLQ-J a null para validar pins null
    await appPrisma.building.update({
      where: { code: 'BLQ-J' },
      data: { latitude: null, longitude: null },
    });

    // Catálogo académico conserva los 9 registros verificados (incluyendo EBIO y MSIS) + documenta 6 pendientes BE-08
    for (const code of ['ESIS', 'MSIS', 'EELC', 'EBIO', 'ECIV', 'EAMB', 'EIND', 'ECON', 'EADM']) {
      const prog = await appPrisma.academicProgram.findUnique({ where: { code } });
      expect(prog, `Programa esperado ${code}`).not.toBeNull();
    }
    expect(PENDING_UNDERGRADUATE_PROGRAMS_BE_08).toHaveLength(6);

    // 2. Coordenadas reales y null en PrismaRadarRepository (findMapPins y findBuildingMapPin) vía PgBouncer :6432
    const buildingA = await appPrisma.building.findUniqueOrThrow({ where: { code: 'BLQ-A' } });
    const radarRepository = new PrismaRadarRepository(appPrisma);
    const guestPins = await radarRepository.findMapPins({}, false);
    const blqAPin = guestPins.find((p) => p.buildingId === buildingA.id);
    const blqKPin = guestPins.find((p) => p.buildingId === blqK.id);
    expect(blqAPin).toMatchObject({ latitude: 4.78282, longitude: -74.04252, events: [] });
    expect(blqKPin).toMatchObject({ latitude: null, longitude: null, events: [] });

    const singlePinA = await radarRepository.findBuildingMapPin('BLQ-A', false);
    const singlePinK = await radarRepository.findBuildingMapPin(blqK.id, false);
    expect(singlePinA).toMatchObject({ latitude: 4.78282, longitude: -74.04252 });
    expect(singlePinK).toMatchObject({ buildingId: blqK.id, latitude: null, longitude: null });

    // 3. Grafo de navegación persistente en PostgreSQL 16 (lectura, FKs reales, buildingId null/UUID, CHECK constraints)
    const navNodes = await appPrisma.navigationNode.findMany({ orderBy: { code: 'asc' } });
    expect(navNodes.length).toBeGreaterThanOrEqual(13);
    const navNodeA = navNodes.find((n) => n.code === 'BLQ-A')!;
    const navNodePlazoleta = navNodes.find((n) => n.code === 'PLAZOLETA')!;
    const navNodeColiseo = navNodes.find((n) => n.code === 'COLISEO')!;
    expect(navNodeA.buildingId).toBe(buildingA.id);
    expect(navNodePlazoleta.buildingId).toBeNull();
    expect(navNodeColiseo.buildingId).toBeNull();

    const navService = new NavigationServiceImpl(new PrismaNavigationRepository(appPrisma));
    const loadedNodes = await navService.getCampusNodes();
    expect(loadedNodes.find((n) => n.code === 'BLQ-A')?.buildingId).toBe(buildingA.id);
    expect(loadedNodes.find((n) => n.code === 'PLAZOLETA')?.buildingId).toBeNull();

    // Resolver por buildingId (UUID) y por code
    const routeByBuildingId = await navService.calculateRoute({
      from: buildingA.id,
      to: 'BLQ-E',
    });
    expect(routeByBuildingId.path).toEqual(['BLQ-A', 'PLAZOLETA', 'BLQ-E']);
    expect(routeByBuildingId.totalDistanceMeters).toBe(85);

    // Integridad referencial FK + CHECK constraints en PG 16 vía PgBouncer :6432
    await expect(
      appPrisma.navigationEdge.create({
        data: {
          fromNodeId: navNodeA.id,
          toNodeId: navNodeA.id,
          distanceMeters: 10,
          accessible: true,
          instruction: 'Auto-ciclo inválido',
        },
      }),
    ).rejects.toThrow();

    await expect(
      appPrisma.navigationEdge.create({
        data: {
          fromNodeId: navNodeA.id,
          toNodeId: navNodePlazoleta.id,
          distanceMeters: -1,
          accessible: true,
          instruction: 'Distancia negativa',
        },
      }),
    ).rejects.toThrow();

    // Verificar ON DELETE SET NULL hacia Building y ON DELETE CASCADE de NavigationNode -> NavigationEdge
    const tempBld = await appPrisma.building.create({
      data: {
        code: `TMP-NAV-${Date.now().toString(36)}`,
        name: 'Bloque Temporal Nav FK',
        floorsCount: 1,
      },
    });
    const tempNavFrom = await appPrisma.navigationNode.create({
      data: {
        code: `NAV-T1-${Date.now().toString(36)}`,
        name: 'Nodo Temporal 1',
        category: 'ACADEMICO',
        hasElevator: true,
        buildingId: tempBld.id,
      },
    });
    const tempNavTo = await appPrisma.navigationNode.create({
      data: {
        code: `NAV-T2-${Date.now().toString(36)}`,
        name: 'Nodo Temporal 2',
        category: 'ACADEMICO',
        hasElevator: true,
      },
    });
    await appPrisma.navigationEdge.create({
      data: {
        fromNodeId: tempNavFrom.id,
        toNodeId: tempNavTo.id,
        distanceMeters: 25,
        accessible: true,
        instruction: 'Tramo temporal',
      },
    });
    await appPrisma.building.delete({ where: { id: tempBld.id } });
    const reloadedNavAfterBldDelete = await appPrisma.navigationNode.findUniqueOrThrow({
      where: { id: tempNavFrom.id },
    });
    expect(reloadedNavAfterBldDelete.buildingId).toBeNull();
    await appPrisma.navigationNode.delete({ where: { id: tempNavFrom.id } });
    expect(
      await appPrisma.navigationEdge.count({
        where: { OR: [{ fromNodeId: tempNavFrom.id }, { toNodeId: tempNavFrom.id }] },
      }),
    ).toBe(0);
    await appPrisma.navigationNode.delete({ where: { id: tempNavTo.id } });

    // 4. HTTP endpoints reales contra PostgreSQL 16 + PgBouncer :6432 (pines, navegación y CRUD admin sports)
    const adminUserId = randomUUID();
    const approverUserId = randomUUID();
    await appPrisma.user.createMany({
      data: [
        {
          id: adminUserId,
          email: `admin-pr310-${adminUserId.slice(0, 6)}@escuelaing.edu.co`,
          passwordHash: 'hash-pr310',
          role: 'ADMIN',
          affiliation: 'PERSONAL',
          isEmailVerified: true,
          tokenVersion: 0,
        },
        {
          id: approverUserId,
          email: `approver-pr310-${approverUserId.slice(0, 6)}@escuelaing.edu.co`,
          passwordHash: 'hash-pr310',
          role: 'MODERADOR',
          affiliation: 'PERSONAL',
          isEmailVerified: true,
          tokenVersion: 0,
        },
      ],
    });
    await appPrisma.userProfile.createMany({
      data: [
        { userId: adminUserId, fullName: 'Admin PR310', habeasDataAcceptedAt: new Date() },
        { userId: approverUserId, fullName: 'Approver PR310', habeasDataAcceptedAt: new Date() },
      ],
    });
    await appPrisma.userCapability.createMany({
      data: [
        { userId: adminUserId, capability: 'ADMINISTRADOR' },
        { userId: approverUserId, capability: 'APROBADOR' },
      ],
    });

    const appConfig = {
      ...loadConfig({
        NODE_ENV: 'test',
        PORT: '4000',
        DATABASE_URL: harness.databaseUrl,
        JWT_SECRET: 'pgbouncer_pr310_jwt_secret_key_123456',
        QR_HMAC_SECRET: 'pgbouncer_pr310_qr_secret_key_123456',
        EMAIL_FROM: 'test@ecimycampus.test',
      }),
      corsOrigin: true,
    };

    const httpApp = await buildApp(appConfig, () => ({
      modules: [
        createCampusModule(appPrisma),
        createAdminCampusModule(appPrisma),
        createNavigationModule(appPrisma),
        radarHttpModule({ radarService: new RadarServiceImpl(radarRepository) }),
      ],
      verifyActorSession: createActorSessionVerifier(appPrisma),
      dispose: async () => {},
    }));

    try {
      const adminToken = `Bearer ${httpApp.jwt.sign({
        id: adminUserId,
        email: 'admin-pr310@escuelaing.edu.co',
        fullName: 'Admin PR310',
        role: 'ADMIN',
        permissions: ['ADMINISTRADOR'],
        tokenVersion: 0,
      })}`;
      const approverToken = `Bearer ${httpApp.jwt.sign({
        id: approverUserId,
        email: 'approver-pr310@escuelaing.edu.co',
        fullName: 'Approver PR310',
        role: 'MODERADOR',
        permissions: ['APROBADOR'],
        tokenVersion: 0,
      })}`;

      // Map pins vía HTTP retornan coordenadas reales y null
      const pinsHttp = await httpApp.inject({ method: 'GET', url: '/api/v1/radar/map/pins' });
      expect(pinsHttp.statusCode).toBe(200);
      const pinAHttp = pinsHttp.json().find((p: { buildingId: string }) => p.buildingId === buildingA.id);
      const pinKHttp = pinsHttp.json().find((p: { buildingId: string }) => p.buildingId === blqK.id);
      expect(pinAHttp).toMatchObject({ latitude: 4.78282, longitude: -74.04252 });
      expect(pinKHttp).toMatchObject({ latitude: null, longitude: null });

      // Navegación vía HTTP leyendo PG16
      const navNodesHttp = await httpApp.inject({ method: 'GET', url: '/api/v1/navigation/nodes' });
      expect(navNodesHttp.statusCode).toBe(200);
      expect(navNodesHttp.json().find((n: { code: string }) => n.code === 'BLQ-A').buildingId).toBe(buildingA.id);

      const navRouteHttp = await httpApp.inject({
        method: 'GET',
        url: '/api/v1/navigation/route?from=BLQ-A&to=BLQ-B',
      });
      expect(navRouteHttp.statusCode).toBe(200);
      expect(navRouteHttp.json()).toMatchObject({
        from: 'BLQ-A',
        to: 'BLQ-B',
        totalDistanceMeters: 110,
        path: ['BLQ-A', 'PLAZOLETA', 'BLQ-B'],
      });
      expect(
        (await httpApp.inject({ method: 'GET', url: '/api/v1/navigation/route?from=BLQ-H&to=BLQ-I&accessibleOnly=true' }))
          .statusCode,
      ).toBe(400);

      // Admin sports CRUD + permisos + 409 + auditoría real en PG
      const sportCode = `SPR-${Date.now().toString(36).slice(-5).toUpperCase()}`;
      expect(
        (
          await httpApp.inject({
            method: 'POST',
            url: '/api/v1/admin/campus/sports',
            headers: { authorization: approverToken },
            payload: { code: sportCode, name: 'Bloqueado', sportTypes: ['Tenis'] },
          })
        ).statusCode,
      ).toBe(403);

      const createdSportHttp = await httpApp.inject({
        method: 'POST',
        url: '/api/v1/admin/campus/sports',
        headers: { authorization: adminToken },
        payload: {
          code: sportCode,
          name: 'Muro de Escalar ECI',
          sportTypes: ['Escalada'],
          latitude: null,
          longitude: null,
        },
      });
      expect(createdSportHttp.statusCode).toBe(201);
      const sportCreated = createdSportHttp.json();
      expect(sportCreated).toMatchObject({
        code: sportCode,
        name: 'Muro de Escalar ECI',
        svgElementId: `ECI-${sportCode}`,
        latitude: null,
        longitude: null,
        isActive: true,
      });

      // Duplicado -> 409 P2002 / ConflictException
      expect(
        (
          await httpApp.inject({
            method: 'POST',
            url: '/api/v1/admin/campus/sports',
            headers: { authorization: adminToken },
            payload: { code: sportCode, name: 'Duplicado PG', sportTypes: ['Escalada'] },
          })
        ).statusCode,
      ).toBe(409);

      // PATCH :id — 4 escenarios explícitos de coordenadas y actualización en PostgreSQL
      // 1) Enviar ambas coordenadas actualiza la ubicación
      const updatedSportHttp = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campus/sports/${sportCreated.id}`,
        headers: { authorization: adminToken },
        payload: {
          name: 'Muro Deportivo Norte',
          sportTypes: ['Escalada', 'Boulder'],
          latitude: 4.7833,
          longitude: -74.0462,
          isActive: false,
        },
      });
      expect(updatedSportHttp.statusCode).toBe(200);
      expect(updatedSportHttp.json()).toMatchObject({
        id: sportCreated.id,
        name: 'Muro Deportivo Norte',
        sportTypes: ['Escalada', 'Boulder'],
        latitude: 4.7833,
        longitude: -74.0462,
        isActive: false,
      });

      // 2) Omitir ambas coordenadas conserva la ubicación anterior
      const omittedCoordsHttp = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campus/sports/${sportCreated.id}`,
        headers: { authorization: adminToken },
        payload: { name: 'Muro Deportivo Norte Conservado' },
      });
      expect(omittedCoordsHttp.statusCode).toBe(200);
      expect(omittedCoordsHttp.json()).toMatchObject({
        name: 'Muro Deportivo Norte Conservado',
        latitude: 4.7833,
        longitude: -74.0462,
      });

      // 3) Enviar solamente latitude o solamente longitude devuelve HTTP 400
      for (const badCoords of [{ latitude: 4.784 }, { longitude: -74.047 }]) {
        expect(
          (
            await httpApp.inject({
              method: 'PATCH',
              url: `/api/v1/admin/campus/sports/${sportCreated.id}`,
              headers: { authorization: adminToken },
              payload: badCoords,
            })
          ).statusCode,
        ).toBe(400);
      }

      // 4) Enviar ambas como null elimina la ubicación
      const clearedCoordsHttp = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/admin/campus/sports/${sportCreated.id}`,
        headers: { authorization: adminToken },
        payload: { latitude: null, longitude: null },
      });
      expect(clearedCoordsHttp.statusCode).toBe(200);
      expect(clearedCoordsHttp.json()).toMatchObject({
        latitude: null,
        longitude: null,
      });

      // Verificar AuditLogs persistidos en PostgreSQL
      const sportAuditLogs = await appPrisma.auditLog.findMany({
        where: { targetId: sportCreated.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(sportAuditLogs.map((l) => l.action)).toEqual([
        'SPORTS_FACILITY_CREATED',
        'SPORTS_FACILITY_UPDATED',
        'SPORTS_FACILITY_UPDATED',
        'SPORTS_FACILITY_UPDATED',
      ]);

      // 5. Reconciliación segura del grafo de navegación:
      //    - No convierte aristas manuales (isSeedManaged=false) en propiedad del seed ni sobrescribe sus datos
      //      incluso cuando coinciden con una arista declarada por el seed.
      //    - Actualiza aristas existentes del seed (isSeedManaged=true).
      //    - Elimina únicamente aristas seed obsoletas (isSeedManaged=true), preservando aristas manuales y nodos externos.
      const allBuildings = await appPrisma.building.findMany({ select: { id: true, code: true } });
      const buildingIdByCode = new Map(allBuildings.map((b) => [b.code, b.id]));
      const customNode = await appPrisma.navigationNode.create({
        data: {
          code: `MIRADOR-${Date.now().toString(36).toUpperCase()}`,
          name: 'Mirador Manual',
          category: 'ESPACIO_ABIERTO',
          hasElevator: true,
        },
      });
      const nodeD = navNodes.find((n) => n.code === 'BLQ-D')!;
      const nodeL = navNodes.find((n) => n.code === 'BLQ-L')!;
      const nodePlazoleta = navNodes.find((n) => n.code === 'PLAZOLETA')!;
      // Arista manual entre dos nodos del seed (A -> D) y arista manual con nodo ajeno al seed (customNode -> A)
      await appPrisma.navigationEdge.createMany({
        data: [
          {
            fromNodeId: navNodeA.id,
            toNodeId: nodeD.id,
            distanceMeters: 99,
            accessible: false,
            instruction: 'Atajo manual administrado',
            isSeedManaged: false,
          },
          {
            fromNodeId: customNode.id,
            toNodeId: navNodeA.id,
            distanceMeters: 30,
            accessible: true,
            instruction: 'Acceso manual mirador',
            isSeedManaged: false,
          },
        ],
      });

      // 5a) Reconciliación incluyendo BLQ-A <-> BLQ-D en el seed (coincidente con la arista manual A -> D)
      //     y actualizando una arista existente del seed (BLQ-A <-> PLAZOLETA)
      const edgesWithManualOverlap = NAVIGATION_BIDIRECTIONAL_EDGES.map((edge) =>
        edge.from === 'BLQ-A' && edge.to === 'PLAZOLETA' ? { ...edge, distanceMeters: 52 } : edge,
      ).concat([{ from: 'BLQ-A', to: 'BLQ-D', distanceMeters: 40, accessible: true }]);
      await reconcileNavigationGraph(appPrisma, buildingIdByCode, edgesWithManualOverlap);

      // La arista manual A -> D conserva isSeedManaged=false y sus datos originales sin sobrescritura
      const preservedOverlapEdge = await appPrisma.navigationEdge.findUniqueOrThrow({
        where: { fromNodeId_toNodeId: { fromNodeId: navNodeA.id, toNodeId: nodeD.id } },
      });
      expect(preservedOverlapEdge).toMatchObject({
        distanceMeters: 99,
        accessible: false,
        instruction: 'Atajo manual administrado',
        isSeedManaged: false,
      });

      // La arista que ya era del seed sí se actualiza manteniendo isSeedManaged=true
      const updatedSeedEdge = await appPrisma.navigationEdge.findUniqueOrThrow({
        where: { fromNodeId_toNodeId: { fromNodeId: navNodeA.id, toNodeId: nodePlazoleta.id } },
      });
      expect(updatedSeedEdge).toMatchObject({
        distanceMeters: 52,
        isSeedManaged: true,
      });

      // 5b) Segunda reconciliación retirando tanto BLQ-A <-> BLQ-D como BLQ-L <-> COLISEO del seed
      const reducedSeedEdges = NAVIGATION_BIDIRECTIONAL_EDGES.filter(
        (e) => !(e.from === 'BLQ-L' && e.to === 'COLISEO'),
      );
      await reconcileNavigationGraph(appPrisma, buildingIdByCode, reducedSeedEdges);

      // La arista manual A -> D sigue existiendo intacta (no fue apropiada ni borrada al retirarse del seed),
      // mientras la inversa D -> A creada por el seed sí fue eliminada al volverse obsoleta.
      const manualAfterRemoval = await appPrisma.navigationEdge.findUnique({
        where: { fromNodeId_toNodeId: { fromNodeId: navNodeA.id, toNodeId: nodeD.id } },
      });
      expect(manualAfterRemoval).toMatchObject({
        distanceMeters: 99,
        accessible: false,
        instruction: 'Atajo manual administrado',
        isSeedManaged: false,
      });
      expect(
        await appPrisma.navigationEdge.findUnique({
          where: { fromNodeId_toNodeId: { fromNodeId: nodeD.id, toNodeId: navNodeA.id } },
        }),
      ).toBeNull();

      // Arista seed obsoleta (BLQ-L <-> COLISEO, isSeedManaged=true) desaparece en ambas direcciones
      expect(
        await appPrisma.navigationEdge.count({
          where: {
            OR: [
              { fromNodeId: nodeL.id, toNodeId: navNodeColiseo.id },
              { fromNodeId: navNodeColiseo.id, toNodeId: nodeL.id },
            ],
          },
        }),
      ).toBe(0);

      // Arista manual hacia nodo personalizado y el nodo personalizado permanecen intactos
      expect(
        await appPrisma.navigationEdge.findUnique({
          where: { fromNodeId_toNodeId: { fromNodeId: customNode.id, toNodeId: navNodeA.id } },
        }),
      ).toMatchObject({
        distanceMeters: 30,
        accessible: true,
        instruction: 'Acceso manual mirador',
        isSeedManaged: false,
      });
      expect(await appPrisma.navigationNode.findUnique({ where: { id: customNode.id } })).not.toBeNull();

      // Idempotencia al volver a restaurar con seedDatabase
      await appPrisma.navigationEdge.deleteMany({
        where: { fromNodeId: navNodeA.id, toNodeId: nodeD.id, isSeedManaged: false },
      });
      await appPrisma.navigationNode.delete({ where: { id: customNode.id } });
      await seedDatabase(appPrisma);
      expect(
        await appPrisma.navigationEdge.count({
          where: { fromNodeId: nodeL.id, toNodeId: navNodeColiseo.id, isSeedManaged: true },
        }),
      ).toBe(1);
      expect(
        await appPrisma.navigationEdge.findUniqueOrThrow({
          where: { fromNodeId_toNodeId: { fromNodeId: navNodeA.id, toNodeId: nodePlazoleta.id } },
        }),
      ).toMatchObject({ distanceMeters: 50, isSeedManaged: true });

      // 6. Rollback atómico real en PostgreSQL 16 + PgBouncer (:6432) ante fallo de AuditLog en deportes
      const ddlPrisma = harness.createDirectPrismaClient('migrator');
      const sportsTriggerFn = 'auth_schema.fail_pr310_sports_audit';
      const sportsTriggerName = 'trg_fail_pr310_sports_audit';
      const rollbackCode = `RLL-${Date.now().toString(36).slice(-5).toUpperCase()}`;
      try {
        await ddlPrisma.$executeRawUnsafe(`
          CREATE OR REPLACE FUNCTION ${sportsTriggerFn}() RETURNS trigger AS $$
          BEGIN
            IF NEW.action IN ('SPORTS_FACILITY_CREATED', 'SPORTS_FACILITY_UPDATED') THEN
              RAISE EXCEPTION 'Simulated audit log failure for PR-3.10 rollback';
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
        `);
        await ddlPrisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${sportsTriggerName} ON auth_schema.audit_logs;`);
        await ddlPrisma.$executeRawUnsafe(`
          CREATE TRIGGER ${sportsTriggerName}
          BEFORE INSERT ON auth_schema.audit_logs
          FOR EACH ROW
          EXECUTE FUNCTION ${sportsTriggerFn}();
        `);

        // CREATE falla al insertar AuditLog -> rollback completo en sports_facilities
        const failedCreateRes = await httpApp.inject({
          method: 'POST',
          url: '/api/v1/admin/campus/sports',
          headers: { authorization: adminToken },
          payload: { code: rollbackCode, name: 'No Debe Persistir', sportTypes: ['Tenis'] },
        });
        expect(failedCreateRes.statusCode).toBe(500);
        expect(await appPrisma.sportsFacility.findUnique({ where: { code: rollbackCode } })).toBeNull();

        // PATCH falla al insertar AuditLog -> rollback completo de nombre, coords y estado
        const failedPatchRes = await httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/admin/campus/sports/${sportCreated.id}`,
          headers: { authorization: adminToken },
          payload: { name: 'Cambio Revertido', latitude: 4.79, longitude: -74.05, isActive: true },
        });
        expect(failedPatchRes.statusCode).toBe(500);
        const revertedSport = await appPrisma.sportsFacility.findUniqueOrThrow({
          where: { id: sportCreated.id },
        });
        expect(revertedSport).toMatchObject({
          name: 'Muro Deportivo Norte Conservado',
          latitude: null,
          longitude: null,
          isActive: false,
        });
      } finally {
        await ddlPrisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${sportsTriggerName} ON auth_schema.audit_logs;`);
        await ddlPrisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${sportsTriggerFn}();`);
        await ddlPrisma.$disconnect();
      }
    } finally {
      await httpApp.close().catch(() => undefined);
    }
  }, 60_000);

  it('PR-4.1 HTTP + PostgreSQL 16 + PgBouncer (:6432): featured, campus/programs PA-10, ETag/304, X-Request-Id y aliases', async () => {
    const approverId = randomUUID();
    const organizerId = randomUUID();
    const studentId = randomUUID();

    await seedDatabase(appPrisma);
    const sisFaculty = await appPrisma.faculty.findFirstOrThrow({
      where: { programs: { some: { code: 'ESIS' } } },
    });
    const buildingA = await appPrisma.building.findUniqueOrThrow({ where: { code: 'BLQ-A' } });

    await appPrisma.user.createMany({
      data: [
        {
          id: approverId,
          email: `approver-pr41-${approverId.slice(0, 6)}@escuelaing.edu.co`,
          passwordHash: 'hash-pr41',
          role: 'MODERADOR',
          affiliation: 'PERSONAL',
          isEmailVerified: true,
          tokenVersion: 0,
        },
        {
          id: organizerId,
          email: `org-pr41-${organizerId.slice(0, 6)}@escuelaing.edu.co`,
          passwordHash: 'hash-pr41',
          role: 'DOCENTE',
          affiliation: 'PERSONAL',
          isEmailVerified: true,
          tokenVersion: 0,
        },
        {
          id: studentId,
          email: `stu-pr41-${studentId.slice(0, 6)}@mail.escuelaing.edu.co`,
          passwordHash: 'hash-pr41',
          role: 'ESTUDIANTE',
          affiliation: 'ESTUDIANTE',
          isEmailVerified: true,
          tokenVersion: 0,
        },
      ],
    });
    await appPrisma.userProfile.createMany({
      data: [
        { userId: approverId, fullName: 'Aprobador PR41', habeasDataAcceptedAt: new Date() },
        {
          userId: organizerId,
          fullName: 'Organizador PR41',
          isAuthorizedOrganizer: true,
          habeasDataAcceptedAt: new Date(),
        },
        {
          userId: studentId,
          fullName: 'Estudiante PR41',
          facultyId: sisFaculty.id,
          habeasDataAcceptedAt: new Date(),
        },
      ],
    });
    await appPrisma.userCapability.createMany({
      data: [
        { userId: approverId, capability: 'APROBADOR' },
        { userId: organizerId, capability: 'PUBLICADOR' },
        { userId: organizerId, capability: 'APROBADOR' },
      ],
    });

    const futureStart = new Date(Date.now() + 72 * 3_600_000);
    const futureEnd = new Date(futureStart.getTime() + 2 * 3_600_000);
    const pubEvent = await appPrisma.event.create({
      data: {
        title: `Evento Featured PR41 ${Date.now().toString(36)}`,
        description: 'Validación real PG16 PR-4.1',
        category: 'ACADEMICO',
        facultyId: sisFaculty.id,
        organizerId,
        organizerName: 'Organizador PR41',
        buildingId: buildingA.id,
        specificLocation: `Auditorio PR41-${Date.now().toString(36)}`,
        startTime: futureStart,
        endTime: futureEnd,
        originalEndTime: futureEnd,
        status: 'PUBLICADO',
        accessType: 'LIBRE',
        price: 0,
        isPublic: true,
        requiresRegistration: true,
        maxCapacity: 2,
        availableCapacity: 2,
        isFeatured: false,
      },
    });
    const draftEvent = await appPrisma.event.create({
      data: {
        title: `Borrador PR41 ${Date.now().toString(36)}`,
        description: 'No publicable aún',
        category: 'ACADEMICO',
        facultyId: sisFaculty.id,
        organizerId,
        organizerName: 'Organizador PR41',
        buildingId: buildingA.id,
        specificLocation: `Sala Borrador ${Date.now().toString(36)}`,
        startTime: futureStart,
        endTime: futureEnd,
        originalEndTime: futureEnd,
        status: 'BORRADOR',
        accessType: 'LIBRE',
        price: 0,
        isPublic: true,
        requiresRegistration: false,
      },
    });

    const appConfig = {
      ...loadConfig({
        NODE_ENV: 'test',
        PORT: '4000',
        DATABASE_URL: harness.databaseUrl,
        JWT_SECRET: 'pgbouncer_pr41_jwt_secret_key_123456',
        QR_HMAC_SECRET: 'pgbouncer_pr41_qr_secret_key_123456',
        EMAIL_FROM: 'test@ecimycampus.test',
      }),
      corsOrigin: true,
    };

    const httpApp = await buildApp(appConfig, (logger) => buildContainer(appConfig, logger));
    try {
      const sign = (
        id: string,
        role: 'ESTUDIANTE' | 'DOCENTE' | 'MODERADOR',
        permissions: Array<'PUBLICADOR' | 'APROBADOR' | 'ADMINISTRADOR'>,
        facultyId?: string,
      ) =>
        `Bearer ${httpApp.jwt.sign({
          id,
          email: `${id}@escuelaing.edu.co`,
          fullName: `User ${id}`,
          role,
          permissions,
          tokenVersion: 0,
          ...(facultyId ? { facultyId } : {}),
        })}`;

      const approverToken = sign(approverId, 'MODERADOR', ['APROBADOR']);
      const selfApproverToken = sign(organizerId, 'DOCENTE', ['PUBLICADOR', 'APROBADOR']);
      const studentToken = sign(studentId, 'ESTUDIANTE', [], sisFaculty.id);

      // 1. PATCH /admin/moderation/events/:id/featured + rollback real + radar destacado
      expect(
        (
          await httpApp.inject({
            method: 'PATCH',
            url: `/api/v1/admin/moderation/events/${pubEvent.id}/featured`,
            headers: { authorization: studentToken, 'x-request-id': 'pr41-trace-403' },
            payload: { featured: true },
          })
        ).statusCode,
      ).toBe(403);

      // Anti auto-curaduría MC-RN-085
      expect(
        (
          await httpApp.inject({
            method: 'PATCH',
            url: `/api/v1/admin/moderation/events/${pubEvent.id}/featured`,
            headers: { authorization: selfApproverToken },
            payload: { featured: true },
          })
        ).statusCode,
      ).toBe(403);

      // Borrador -> 409
      expect(
        (
          await httpApp.inject({
            method: 'PATCH',
            url: `/api/v1/admin/moderation/events/${draftEvent.id}/featured`,
            headers: { authorization: approverToken },
            payload: { featured: true },
          })
        ).statusCode,
      ).toBe(409);

      const featureOk = await httpApp.inject({
        method: 'PATCH',
        url: `/api/v1/admin/moderation/events/${pubEvent.id}/featured`,
        headers: { authorization: approverToken, 'x-request-id': 'pr41-featured-200' },
        payload: { featured: true },
      });
      expect(featureOk.statusCode).toBe(200);
      expect(featureOk.headers['x-request-id']).toBe('pr41-featured-200');
      expect(featureOk.json()).toMatchObject({ id: pubEvent.id, isFeatured: true, featured: true });

      const featuredRadar = await httpApp.inject({
        method: 'GET',
        url: '/api/v1/radar/featured',
        headers: { authorization: studentToken },
      });
      expect(featuredRadar.statusCode).toBe(200);
      expect((featuredRadar.json() as Array<{ id: string }>).some((e) => e.id === pubEvent.id)).toBe(true);

      const featAudit = await appPrisma.auditLog.findFirst({
        where: { action: 'EVENT_FEATURED_CHANGED', targetId: pubEvent.id },
      });
      expect(featAudit).not.toBeNull();

      // Trigger real en auth_schema.audit_logs verifica rollback de isFeatured en PG16
      const ddlPrisma = harness.createDirectPrismaClient('migrator');
      const trigFn = 'auth_schema.fail_pr41_featured_audit';
      const trigName = 'trg_fail_pr41_featured_audit';
      try {
        await ddlPrisma.$executeRawUnsafe(`
          CREATE OR REPLACE FUNCTION ${trigFn}() RETURNS trigger AS $$
          BEGIN
            IF NEW.action = 'EVENT_FEATURED_CHANGED' THEN
              RAISE EXCEPTION 'Simulated audit failure for PR-4.1 rollback';
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
        `);
        await ddlPrisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${trigName} ON auth_schema.audit_logs;`);
        await ddlPrisma.$executeRawUnsafe(`
          CREATE TRIGGER ${trigName}
          BEFORE INSERT ON auth_schema.audit_logs
          FOR EACH ROW
          EXECUTE FUNCTION ${trigFn}();
        `);

        const failToggle = await httpApp.inject({
          method: 'PATCH',
          url: `/api/v1/admin/moderation/events/${pubEvent.id}/featured`,
          headers: { authorization: approverToken },
          payload: { featured: false },
        });
        expect(failToggle.statusCode).toBe(500);
        const stillFeatured = await appPrisma.event.findUniqueOrThrow({ where: { id: pubEvent.id } });
        expect(stillFeatured.isFeatured).toBe(true);
      } finally {
        await ddlPrisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${trigName} ON auth_schema.audit_logs;`);
        await ddlPrisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${trigFn}();`);
        await ddlPrisma.$disconnect();
      }

      // 2. GET /api/v1/campus/programs PA-10 + ETag/304 contra PostgreSQL 16
      const progsRes = await httpApp.inject({
        method: 'GET',
        url: `/api/v1/campus/programs?facultyId=${sisFaculty.id}`,
      });
      expect(progsRes.statusCode).toBe(200);
      expect(progsRes.headers.etag).toBeTruthy();
      expect(progsRes.headers['cache-control']).toBe('public, max-age=300');
      expect(progsRes.headers['x-request-id']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      expect(progsRes.json().length).toBeGreaterThanOrEqual(1);
      expect(progsRes.json()[0]).toMatchObject({
        facultyId: sisFaculty.id,
        facultyName: sisFaculty.name,
        accentColor: sisFaculty.hexColor,
        officialUrl: null,
        isActive: true,
      });

      const progs304 = await httpApp.inject({
        method: 'GET',
        url: `/api/v1/campus/programs?facultyId=${sisFaculty.id}`,
        headers: { 'if-none-match': progsRes.headers.etag as string },
      });
      expect(progs304.statusCode).toBe(304);
      expect(progs304.body).toBe('');

      expect((await httpApp.inject({ method: 'GET', url: '/api/v1/campus/programs?facultyId=bad' })).statusCode).toBe(400);
      expect(
        (
          await httpApp.inject({
            method: 'GET',
            url: '/api/v1/campus/programs?facultyId=99999999-9999-4999-8999-999999999999',
          })
        ).statusCode,
      ).toBe(404);

      // 3. Aliases aditivos en PostgreSQL 16 + PgBouncer (:6432): POST/DELETE registrations, PATCH /users/me, GET /admin/analytics/dashboard
      const aliasReg = await httpApp.inject({
        method: 'POST',
        url: `/api/v1/events/${pubEvent.id}/registrations`,
        headers: { authorization: studentToken },
      });
      expect(aliasReg.statusCode).toBe(201);
      expect((await appPrisma.event.findUniqueOrThrow({ where: { id: pubEvent.id } })).availableCapacity).toBe(1);

      const aliasCancelReg = await httpApp.inject({
        method: 'DELETE',
        url: `/api/v1/events/${pubEvent.id}/registrations/me`,
        headers: { authorization: studentToken },
      });
      expect(aliasCancelReg.statusCode).toBe(200);
      expect((await appPrisma.event.findUniqueOrThrow({ where: { id: pubEvent.id } })).availableCapacity).toBe(2);

      const aliasPatchMe = await httpApp.inject({
        method: 'PATCH',
        url: '/api/v1/users/me',
        headers: { authorization: studentToken },
        payload: { academicProgram: 'Ingeniería de Sistemas', semester: 6 },
      });
      expect(aliasPatchMe.statusCode).toBe(200);
      expect(aliasPatchMe.json()).toMatchObject({ semester: 6, academicProgram: 'Ingeniería de Sistemas' });

      const aliasAnalytics = await httpApp.inject({
        method: 'GET',
        url: '/api/v1/admin/analytics/dashboard',
        headers: { authorization: approverToken },
      });
      expect(aliasAnalytics.statusCode).toBe(200);
      expect(aliasAnalytics.json()).toMatchObject({
        totalPublishedEvents: expect.any(Number),
      });
    } finally {
      await httpApp.close().catch(() => undefined);
    }
  }, 60_000);
});

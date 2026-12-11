import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import { getCriticalConfigIssues, loadConfig, type AppConfig } from '../../src/config/env';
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
});

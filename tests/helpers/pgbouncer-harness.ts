import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import {
  GenericContainer,
  Network,
  Wait,
  type StartedNetwork,
  type StartedTestContainer,
} from 'testcontainers';

const ROOT = join(__dirname, '..', '..');
const PRISMA_CLI = join(ROOT, 'node_modules', 'prisma', 'build', 'index.js');

export const POSTGRES_IMAGE = 'postgres:16-alpine';
export const PGBOUNCER_IMAGE = 'edoburu/pgbouncer:v1.26.1-p0';
export const PGBOUNCER_CONTAINER_PORT = 6432;

const ROLE_NAMES = {
  app: 'ecimycampus_app',
  migrator: 'ecimycampus_migrator',
  backup: 'ecimycampus_backup',
  // PostgreSQL reserves the `pg_` role-name prefix (SQLSTATE 42939); use `ecimycampus_ops` in self-managed PG16 tests.
  ops: 'ecimycampus_ops',
} as const;

export interface PgBouncerHarnessOptions {
  readonly database?: string;
  readonly defaultPoolSize?: number;
  readonly maxClientConn?: number;
}

export interface PgBouncerPoolRow {
  database: string;
  user: string;
  cl_active: number;
  cl_waiting: number;
  sv_active: number;
  sv_idle: number;
  sv_used: number;
  pool_mode: string | null;
}

export interface PgBouncerStatsRow {
  database: string;
  total_xact_count: number;
  total_query_count: number;
  total_wait_time: number;
}

export interface PostgresRoleInfo {
  rolname: string;
  rolsuper: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolconnlimit: number;
}

export type HarnessSqlTarget = 'app-pgbouncer' | 'migrator' | 'backup' | 'ops' | 'admin';

export interface PgBouncerHarness {
  readonly postgresHost: string;
  readonly postgresPort: number;
  readonly pgbouncerHost: string;
  readonly pgbouncerPort: number;
  readonly database: string;
  readonly adminDatabaseUrl: string;
  readonly directUrl: string;
  readonly backupDatabaseUrl: string;
  readonly opsDatabaseUrl: string;
  readonly databaseUrl: string;
  readonly pgbouncerUrlWithoutFlag: string;
  readonly pgbouncerStatsUrl: string;
  readonly roles: typeof ROLE_NAMES;
  applyMigrations(overrideDirectUrl?: string): void;
  createAppPrismaClient(options?: { pgbouncerParam?: boolean; connectionLimit?: number; poolTimeout?: number }): PrismaClient;
  createDirectPrismaClient(role?: 'migrator' | 'admin' | 'app'): PrismaClient;
  buildPgBouncerUrlForRole(role: 'app' | 'migrator' | 'backup' | 'ops', targetDb?: string): string;
  executeSql<T extends Record<string, unknown> = Record<string, unknown>>(
    target: HarnessSqlTarget,
    sql: string,
    values?: unknown[],
  ): Promise<T[]>;
  queryPgBouncerStats(): Promise<PgBouncerStatsRow[]>;
  queryPgBouncerPools(): Promise<PgBouncerPoolRow[]>;
  queryPgBouncerConfig(): Promise<Record<string, string>>;
  queryPostgresRoleInfo(): Promise<PostgresRoleInfo[]>;
  stop(): Promise<void>;
}

let cachedDockerAvailability: boolean | null = null;

/** Checks whether a Docker daemon is reachable for Testcontainers suites. */
export function isDockerAvailable(): boolean {
  if (cachedDockerAvailability !== null) {
    return cachedDockerAvailability;
  }
  try {
    execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      stdio: 'ignore',
      timeout: 3_000,
    });
    cachedDockerAvailability = true;
  } catch {
    cachedDockerAvailability = false;
  }
  return cachedDockerAvailability;
}

/** True when CI or explicit PgBouncer test mode forbids silently skipping Docker tests. */
export function isContainerHarnessRequired(): boolean {
  return process.env.CI === 'true' || process.env.REQUIRE_PGBOUNCER_TESTS === 'true';
}

function generateTestPassword(): string {
  return `Tc_${randomBytes(12).toString('hex')}`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function quoteIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function buildPostgresUrl(params: {
  user: string;
  password: string;
  host: string;
  port: number;
  database: string;
  query?: Record<string, string | number | boolean>;
}): string {
  const url = new URL(`postgresql://${params.host}:${params.port}/${params.database}`);
  url.username = params.user;
  url.password = params.password;
  if (params.query) {
    for (const [key, value] of Object.entries(params.query)) {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

async function withPgClient<T>(connectionString: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function provisionRolesAndBaseGrants(
  adminConnectionString: string,
  database: string,
  passwords: Record<keyof typeof ROLE_NAMES, string>,
): Promise<void> {
  await withPgClient(adminConnectionString, async (client) => {
    const dbIdent = quoteIdent(database);

    await client.query(`
      CREATE ROLE ${ROLE_NAMES.migrator} WITH LOGIN PASSWORD ${quoteLiteral(passwords.migrator)}
        NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 2;
      CREATE ROLE ${ROLE_NAMES.app} WITH LOGIN PASSWORD ${quoteLiteral(passwords.app)}
        NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 45;
      CREATE ROLE ${ROLE_NAMES.backup} WITH LOGIN PASSWORD ${quoteLiteral(passwords.backup)}
        NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 2;
      CREATE ROLE ${ROLE_NAMES.ops} WITH LOGIN PASSWORD ${quoteLiteral(passwords.ops)}
        NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 6;
    `);

    await client.query(`
      GRANT CONNECT, CREATE ON DATABASE ${dbIdent} TO ${ROLE_NAMES.migrator};
      GRANT ALL ON SCHEMA public TO ${ROLE_NAMES.migrator};

      GRANT CONNECT ON DATABASE ${dbIdent} TO ${ROLE_NAMES.app};
      GRANT CONNECT ON DATABASE ${dbIdent} TO ${ROLE_NAMES.backup};
      GRANT CONNECT ON DATABASE ${dbIdent} TO ${ROLE_NAMES.ops};
      GRANT pg_read_all_stats TO ${ROLE_NAMES.ops};
    `);
  });
}

async function grantRuntimeSchemaPrivileges(adminConnectionString: string): Promise<void> {
  await withPgClient(adminConnectionString, async (client) => {
    await client.query(`
      GRANT USAGE ON SCHEMA auth_schema, campus_schema, events_schema TO ${ROLE_NAMES.app};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth_schema, campus_schema, events_schema TO ${ROLE_NAMES.app};
      GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA auth_schema, campus_schema, events_schema TO ${ROLE_NAMES.app};
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA events_schema TO ${ROLE_NAMES.app};

      GRANT USAGE ON SCHEMA auth_schema, campus_schema, events_schema TO ${ROLE_NAMES.backup};
      GRANT SELECT ON ALL TABLES IN SCHEMA auth_schema, campus_schema, events_schema TO ${ROLE_NAMES.backup};
    `);
  });
}

function runPrismaMigrateDeploy(directUrl: string, databaseUrlForSchemaParse: string): void {
  execFileSync(process.execPath, [PRISMA_CLI, 'migrate', 'deploy'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: databaseUrlForSchemaParse,
      DIRECT_URL: directUrl,
    },
    encoding: 'utf8',
    stdio: 'pipe',
  });
}

async function waitForPgBouncerReady(
  pgbouncerStatsUrl: string,
  pgbouncerAppUrl: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      await withPgClient(pgbouncerStatsUrl, async (statsClient) => {
        const res = await statsClient.query<{ key: string; value: string }>('SHOW CONFIG');
        const poolMode = res.rows.find((row) => row.key === 'pool_mode')?.value;
        if (poolMode !== 'transaction') {
          throw new Error(`Expected PgBouncer pool_mode=transaction, got ${String(poolMode)}`);
        }
      });

      await withPgClient(pgbouncerAppUrl, async (appClient) => {
        const res = await appClient.query<{ ok: number }>('SELECT 1 AS ok');
        if (res.rows[0]?.ok !== 1) {
          throw new Error('PgBouncer app SELECT 1 returned unexpected result');
        }
      });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`PgBouncer did not become ready within ${timeoutMs}ms: ${detail}`);
}

/**
 * Starts an isolated PostgreSQL 16 + edoburu/pgbouncer (transaction pooling) Testcontainers stack,
 * provisions least-privilege institutional roles, applies Prisma migrations via DIRECT_URL,
 * and exposes observability helpers against PgBouncer's admin database.
 */
export async function startPgBouncerTestHarness(
  options: PgBouncerHarnessOptions = {},
): Promise<PgBouncerHarness> {
  const database = options.database ?? 'ecimycampus_test';
  const defaultPoolSize = options.defaultPoolSize ?? 40;
  const maxClientConn = options.maxClientConn ?? 500;
  const adminUser = 'postgres';
  const adminPassword = generateTestPassword();
  const rolePasswords: Record<keyof typeof ROLE_NAMES, string> = {
    app: generateTestPassword(),
    migrator: generateTestPassword(),
    backup: generateTestPassword(),
    ops: generateTestPassword(),
  };

  let network: StartedNetwork | undefined;
  let postgresContainer: StartedPostgreSqlContainer | undefined;
  let pgbouncerContainer: StartedTestContainer | undefined;

  const cleanup = async () => {
    await pgbouncerContainer?.stop().catch(() => undefined);
    await postgresContainer?.stop().catch(() => undefined);
    await network?.stop().catch(() => undefined);
  };

  try {
    network = await new Network().start();

    postgresContainer = await new PostgreSqlContainer(POSTGRES_IMAGE)
      .withNetwork(network)
      .withNetworkAliases('postgres')
      .withDatabase(database)
      .withUsername(adminUser)
      .withPassword(adminPassword)
      .start();

    const postgresHost = postgresContainer.getHost();
    const postgresPort = postgresContainer.getMappedPort(5432);

    const adminDatabaseUrl = buildPostgresUrl({
      user: adminUser,
      password: adminPassword,
      host: postgresHost,
      port: postgresPort,
      database,
    });
    const directUrl = buildPostgresUrl({
      user: ROLE_NAMES.migrator,
      password: rolePasswords.migrator,
      host: postgresHost,
      port: postgresPort,
      database,
    });
    const directAppUrl = buildPostgresUrl({
      user: ROLE_NAMES.app,
      password: rolePasswords.app,
      host: postgresHost,
      port: postgresPort,
      database,
    });
    const backupDatabaseUrl = buildPostgresUrl({
      user: ROLE_NAMES.backup,
      password: rolePasswords.backup,
      host: postgresHost,
      port: postgresPort,
      database,
    });
    const opsDatabaseUrl = buildPostgresUrl({
      user: ROLE_NAMES.ops,
      password: rolePasswords.ops,
      host: postgresHost,
      port: postgresPort,
      database,
    });

    await provisionRolesAndBaseGrants(adminDatabaseUrl, database, rolePasswords);
    runPrismaMigrateDeploy(directUrl, directUrl);
    await grantRuntimeSchemaPrivileges(adminDatabaseUrl);

    const userlistContent = [
      `"${ROLE_NAMES.app}" "${rolePasswords.app}"`,
      `"${ROLE_NAMES.ops}" "${rolePasswords.ops}"`,
      '',
    ].join('\n');

    const pgbouncerHbaContent = [
      `host ${database} ${ROLE_NAMES.app} 0.0.0.0/0 scram-sha-256`,
      `host ${database} ${ROLE_NAMES.app} ::/0 scram-sha-256`,
      `host pgbouncer ${ROLE_NAMES.ops} 0.0.0.0/0 scram-sha-256`,
      `host pgbouncer ${ROLE_NAMES.ops} ::/0 scram-sha-256`,
      'host all all 0.0.0.0/0 reject',
      'host all all ::/0 reject',
      '',
    ].join('\n');

    pgbouncerContainer = await new GenericContainer(PGBOUNCER_IMAGE)
      .withNetwork(network)
      .withNetworkAliases('pgbouncer')
      .withExposedPorts(PGBOUNCER_CONTAINER_PORT)
      .withCopyContentToContainer([
        { content: userlistContent, target: '/etc/pgbouncer/userlist.txt', mode: 0o644 },
        { content: pgbouncerHbaContent, target: '/etc/pgbouncer/pgbouncer_hba.conf', mode: 0o644 },
      ])
      .withEnvironment({
        DB_HOST: 'postgres',
        DB_PORT: '5432',
        DB_NAME: database,
        DB_USER: ROLE_NAMES.app,
        DB_PASSWORD: rolePasswords.app,
        LISTEN_ADDR: '0.0.0.0',
        LISTEN_PORT: String(PGBOUNCER_CONTAINER_PORT),
        POOL_MODE: 'transaction',
        AUTH_TYPE: 'hba',
        AUTH_HBA_FILE: '/etc/pgbouncer/pgbouncer_hba.conf',
        AUTH_FILE: '/etc/pgbouncer/userlist.txt',
        DEFAULT_POOL_SIZE: String(defaultPoolSize),
        MAX_CLIENT_CONN: String(maxClientConn),
        MAX_PREPARED_STATEMENTS: '0',
        SERVER_RESET_QUERY: 'DISCARD ALL',
        IGNORE_STARTUP_PARAMETERS: 'extra_float_digits,application_name',
        STATS_USERS: ROLE_NAMES.ops,
        ADMIN_USERS: adminUser,
      })
      .withWaitStrategy(Wait.forListeningPorts())
      .withStartupTimeout(60_000)
      .start();

    const pgbouncerHost = pgbouncerContainer.getHost();
    const pgbouncerPort = pgbouncerContainer.getMappedPort(PGBOUNCER_CONTAINER_PORT);

    const databaseUrl = buildPostgresUrl({
      user: ROLE_NAMES.app,
      password: rolePasswords.app,
      host: pgbouncerHost,
      port: pgbouncerPort,
      database,
      query: { pgbouncer: true, connection_limit: 8, pool_timeout: 10 },
    });
    const pgbouncerUrlWithoutFlag = buildPostgresUrl({
      user: ROLE_NAMES.app,
      password: rolePasswords.app,
      host: pgbouncerHost,
      port: pgbouncerPort,
      database,
      query: { connection_limit: 1 },
    });
    const pgbouncerStatsUrl = buildPostgresUrl({
      user: ROLE_NAMES.ops,
      password: rolePasswords.ops,
      host: pgbouncerHost,
      port: pgbouncerPort,
      database: 'pgbouncer',
    });

    await waitForPgBouncerReady(pgbouncerStatsUrl, pgbouncerUrlWithoutFlag);

    return {
      postgresHost,
      postgresPort,
      pgbouncerHost,
      pgbouncerPort,
      database,
      adminDatabaseUrl,
      directUrl,
      backupDatabaseUrl,
      opsDatabaseUrl,
      databaseUrl,
      pgbouncerUrlWithoutFlag,
      pgbouncerStatsUrl,
      roles: ROLE_NAMES,
      applyMigrations(overrideDirectUrl?: string) {
        const targetDirectUrl = overrideDirectUrl ?? directUrl;
        runPrismaMigrateDeploy(targetDirectUrl, databaseUrl);
      },
      createAppPrismaClient(clientOptions = {}) {
        const usePgBouncerFlag = clientOptions.pgbouncerParam ?? true;
        const url = new URL(databaseUrl);
        if (!usePgBouncerFlag) {
          url.searchParams.delete('pgbouncer');
        }
        if (clientOptions.connectionLimit !== undefined) {
          url.searchParams.set('connection_limit', String(clientOptions.connectionLimit));
        }
        if (clientOptions.poolTimeout !== undefined) {
          url.searchParams.set('pool_timeout', String(clientOptions.poolTimeout));
        }
        return new PrismaClient({ datasourceUrl: url.toString() });
      },
      createDirectPrismaClient(role: 'migrator' | 'admin' | 'app' = 'migrator') {
        const url =
          role === 'admin' ? adminDatabaseUrl : role === 'app' ? directAppUrl : directUrl;
        return new PrismaClient({ datasourceUrl: url });
      },
      buildPgBouncerUrlForRole(role: 'app' | 'migrator' | 'backup' | 'ops', targetDb = database) {
        return buildPostgresUrl({
          user: ROLE_NAMES[role],
          password: rolePasswords[role],
          host: pgbouncerHost,
          port: pgbouncerPort,
          database: targetDb,
        });
      },
      async executeSql<T extends Record<string, unknown> = Record<string, unknown>>(
        target: HarnessSqlTarget,
        sql: string,
        values?: unknown[],
      ) {
        const connectionString =
          target === 'app-pgbouncer'
            ? pgbouncerUrlWithoutFlag
            : target === 'migrator'
              ? directUrl
              : target === 'backup'
                ? backupDatabaseUrl
                : target === 'ops'
                  ? opsDatabaseUrl
                  : adminDatabaseUrl;
        return withPgClient(connectionString, async (client) => {
          const result = values ? await client.query<T>(sql, values) : await client.query<T>(sql);
          return result.rows;
        });
      },
      async queryPgBouncerStats() {
        return withPgClient(pgbouncerStatsUrl, async (client) => {
          const result = await client.query<Record<string, string>>('SHOW STATS');
          return result.rows.map((row) => ({
            database: String(row.database),
            total_xact_count: Number(row.total_xact_count),
            total_query_count: Number(row.total_query_count),
            total_wait_time: Number(row.total_wait_time),
          }));
        });
      },
      async queryPgBouncerPools() {
        return withPgClient(pgbouncerStatsUrl, async (client) => {
          const result = await client.query<Record<string, string | null>>('SHOW POOLS');
          return result.rows.map((row) => ({
            database: String(row.database),
            user: String(row.user),
            cl_active: Number(row.cl_active ?? 0),
            cl_waiting: Number(row.cl_waiting ?? 0),
            sv_active: Number(row.sv_active ?? 0),
            sv_idle: Number(row.sv_idle ?? 0),
            sv_used: Number(row.sv_used ?? 0),
            pool_mode: row.pool_mode ?? null,
          }));
        });
      },
      async queryPgBouncerConfig() {
        return withPgClient(pgbouncerStatsUrl, async (client) => {
          const result = await client.query<{ key: string; value: string | null }>('SHOW CONFIG');
          const entries: Record<string, string> = {};
          for (const row of result.rows) {
            if (row.value !== null) {
              entries[row.key] = row.value;
            }
          }
          return entries;
        });
      },
      async queryPostgresRoleInfo() {
        return withPgClient(adminDatabaseUrl, async (client) => {
          const result = await client.query<PostgresRoleInfo>(
            `
            SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolconnlimit
            FROM pg_roles
            WHERE rolname = ANY($1)
            ORDER BY rolname ASC
            `,
            [[ROLE_NAMES.app, ROLE_NAMES.migrator, ROLE_NAMES.backup, ROLE_NAMES.ops]],
          );
          return result.rows;
        });
      },
      stop: cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

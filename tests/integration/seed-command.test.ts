import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it } from 'vitest';
import { isContainerHarnessRequired } from '../helpers/pgbouncer-harness';

/**
 * `npm run prisma:seed` runs `prisma/seed.ts` as a standalone CLI script. Other tests invoke
 * `seedDatabase` directly and would not notice if the file stopped calling `main()`.
 * Fails fast when CI / REQUIRE_PGBOUNCER_TESTS is active and TEST_DATABASE_URL is missing.
 * Requires a database whose name contains "test".
 */
const databaseUrl = process.env.TEST_DATABASE_URL;

if (isContainerHarnessRequired() && !databaseUrl) {
  throw new Error('TEST_DATABASE_URL is required in CI / REQUIRE_PGBOUNCER_TESTS mode to run seed CLI integration tests.');
}

if (databaseUrl && !new URL(databaseUrl).pathname.includes('test')) {
  throw new Error('TEST_DATABASE_URL must point to a database whose name contains "test".');
}

describe.skipIf(!databaseUrl)('Seed command (prisma/seed.ts as CLI script)', () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('inserts campus catalog when run, and is idempotent', async () => {
    const root = join(__dirname, '..', '..');
    const run = () =>
      execFileSync(process.execPath, [join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'prisma/seed.ts'], {
        cwd: root,
        env: { ...process.env, DATABASE_URL: databaseUrl },
        encoding: 'utf8',
      });

    await prisma.$executeRawUnsafe(`
      TRUNCATE auth_schema.users, campus_schema.universities, campus_schema.faculties,
               campus_schema.sports_facilities, campus_schema.buildings, campus_schema.navigation_nodes CASCADE
    `);

    const output = run();
    const counts = async () => ({
      buildings: await prisma.building.count(),
      faculties: await prisma.faculty.count(),
      programs: await prisma.academicProgram.count(),
      sports: await prisma.sportsFacility.count(),
      navigationNodes: await prisma.navigationNode.count(),
      navigationEdges: await prisma.navigationEdge.count(),
    });
    const first = await counts();
    // Known places are geocoded on first seed (fresh DB), not only on re-runs.
    const firstRun = await prisma.building.findUniqueOrThrow({ where: { code: 'BLQ-A' } });
    expect(firstRun).toMatchObject({ latitude: 4.78282, longitude: -74.04252 });
    run();

    expect(output).toMatch(/Official campus catalog ready/);
    expect(first.buildings).toBe(13);
    expect(first.faculties).toBe(5);
    expect(first.programs).toBe(9);
    expect(first.sports).toBe(4);
    expect(first.navigationNodes).toBe(13);
    expect(first.navigationEdges).toBe(26);
    expect(await counts()).toEqual(first);
  }, 120_000);

  it('places known buildings and sports facilities on the map, leaving unverified ones null', async () => {
    const located = await prisma.building.findMany({ where: { latitude: { not: null } }, select: { code: true } });
    const codes = located.map((b) => b.code);
    const coliseo = await prisma.sportsFacility.findUniqueOrThrow({ where: { code: 'COL-OTO' } });
    const bloqueA = await prisma.building.findUniqueOrThrow({ where: { code: 'BLQ-A' } });

    expect(codes).toEqual(expect.arrayContaining(['BLQ-A', 'BLQ-F', 'BIB-LLR']));
    expect(bloqueA).toMatchObject({ latitude: 4.78282, longitude: -74.04252 });
    expect(coliseo).toMatchObject({ latitude: 4.78317, longitude: -74.04632 });
    // These are not verified yet: stay null instead of fabricating coordinates.
    expect(codes).not.toContain('BLQ-J');
  });

  it('re-seeding does not overwrite coordinates set by an admin on an unlocated building', async () => {
    await prisma.building.update({ where: { code: 'BLQ-J' }, data: { latitude: 4.7799, longitude: -74.0411 } });
    const root = join(__dirname, '..', '..');

    execFileSync(process.execPath, [join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'prisma/seed.ts'], {
      cwd: root,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      encoding: 'utf8',
    });

    expect(await prisma.building.findUniqueOrThrow({ where: { code: 'BLQ-J' } })).toMatchObject({
      latitude: 4.7799,
      longitude: -74.0411,
    });
  }, 120_000);
});

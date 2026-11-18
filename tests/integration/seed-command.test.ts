import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * `npm run prisma:seed` ejecuta `prisma/seed.ts` como programa. Las demás pruebas llaman a
 * `seedDatabase` directamente y no notarían que el archivo dejó de invocar `main()`.
 * Se omite sin TEST_DATABASE_URL. Exige una base cuyo nombre contenga "test".
 */
const databaseUrl = process.env.TEST_DATABASE_URL;

if (databaseUrl && !new URL(databaseUrl).pathname.includes('test')) {
  throw new Error('TEST_DATABASE_URL debe apuntar a una base cuyo nombre contenga "test".');
}

describe.skipIf(!databaseUrl)('Comando de seed (prisma/seed.ts como programa)', () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('inserta el catálogo del campus al ejecutarse, y es idempotente', async () => {
    const root = join(__dirname, '..', '..');
    const run = () =>
      execFileSync(process.execPath, [join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'prisma/seed.ts'], {
        cwd: root,
        env: { ...process.env, DATABASE_URL: databaseUrl },
        encoding: 'utf8',
      });

    await prisma.$executeRawUnsafe(`
      TRUNCATE auth_schema.users, campus_schema.universities, campus_schema.faculties,
               campus_schema.sports_facilities, campus_schema.buildings CASCADE
    `);

    const output = run();
    const counts = async () => ({
      buildings: await prisma.building.count(),
      faculties: await prisma.faculty.count(),
      sports: await prisma.sportsFacility.count(),
    });
    const first = await counts();
    run();

    expect(output).toMatch(/Catálogo oficial del campus listo/);
    expect(first.buildings).toBeGreaterThan(0);
    expect(first.faculties).toBeGreaterThan(0);
    expect(first.sports).toBeGreaterThan(0);
    expect(await counts()).toEqual(first);
  }, 120_000);
});

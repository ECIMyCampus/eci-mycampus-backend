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
    // Ya en la primera siembra (base nueva) los lugares conocidos quedan ubicados, no solo al repetirla.
    const firstRun = await prisma.building.findUniqueOrThrow({ where: { code: 'BLQ-A' } });
    expect(firstRun).toMatchObject({ latitude: 4.78282, longitude: -74.04252 });
    run();

    expect(output).toMatch(/Catálogo oficial del campus listo/);
    expect(first.buildings).toBe(13);
    expect(first.faculties).toBe(5);
    expect(first.programs).toBe(9);
    expect(first.sports).toBe(4);
    expect(first.navigationNodes).toBe(13);
    expect(first.navigationEdges).toBe(26);
    expect(await counts()).toEqual(first);
  }, 120_000);

  it('deja ubicados en el mapa los edificios y escenarios conocidos, y sin ubicar los que faltan', async () => {
    const located = await prisma.building.findMany({ where: { latitude: { not: null } }, select: { code: true } });
    const codes = located.map((b) => b.code);
    const coliseo = await prisma.sportsFacility.findUniqueOrThrow({ where: { code: 'COL-OTO' } });
    const bloqueA = await prisma.building.findUniqueOrThrow({ where: { code: 'BLQ-A' } });

    expect(codes).toEqual(expect.arrayContaining(['BLQ-A', 'BLQ-F', 'BIB-LLR']));
    expect(bloqueA).toMatchObject({ latitude: 4.78282, longitude: -74.04252 });
    expect(coliseo).toMatchObject({ latitude: 4.78317, longitude: -74.04632 });
    // Estos aún no se han ubicado: quedan en null en vez de inventar una coordenada.
    expect(codes).not.toContain('BLQ-J');
  });

  it('volver a sembrar no borra las coordenadas que un administrador puso en un edificio sin ubicación en el seed', async () => {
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

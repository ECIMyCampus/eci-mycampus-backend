import { createHmac, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { PrismaClient, type EventCategory } from '@prisma/client';
import { seedDatabase } from '../prisma/seed';

const ACTIVE_EVENT_COUNT = 220;
const STUDENT_USER_COUNT = 320;
const CONTENTION_EVENT_CAPACITY = 20;

const CATEGORIES: EventCategory[] = [
  'ACADEMICO',
  'DEPORTIVO',
  'CULTURAL',
  'ESTUDIANTIL',
  'INSTITUCIONAL',
  'BIENESTAR',
];

function signHs256Jwt(payload: Record<string, unknown>, secret: string): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const signatureB64 = createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${signatureB64}`;
}

function deterministicUuid(prefix: string, index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `${prefix}-${hex}`;
}

async function main(): Promise<void> {
  const directUrl = process.env.DIRECT_URL;
  const jwtSecret = process.env.LT_JWT_SECRET;
  const outputPath = process.env.LT_FIXTURES_OUTPUT ?? '/tmp/loadtest-fixtures.json';

  if (!directUrl) {
    throw new Error('DIRECT_URL is required to seed the load-testing database.');
  }
  if (!jwtSecret || jwtSecret.length < 16) {
    throw new Error('LT_JWT_SECRET (>= 16 chars) is required to mint ephemeral load-test JWTs.');
  }

  const prisma = new PrismaClient({ datasourceUrl: directUrl });
  try {
    await seedDatabase(prisma);

    const buildings = await prisma.building.findMany({
      where: { isActive: true },
      select: { id: true, code: true },
      orderBy: { code: 'asc' },
    });
    if (buildings.length === 0) {
      throw new Error('Seeded database returned zero active buildings.');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const expSec = nowSec + 2 * 60 * 60;

    // Seed 6 ADMINISTRADOR users for /api/v1/analytics/dashboard reads (respects real 60 req/min/admin prod limit).
    const admins: Array<{ id: string; email: string; token: string; ip: string }> = [];
    for (let a = 1; a <= 6; a += 1) {
      const adminId = deterministicUuid('00000000-0000-4000-8000', a);
      const adminEmail = a === 1 ? 'loadtest.admin@escuelaing.edu.co' : `loadtest.admin.${a}@escuelaing.edu.co`;
      await prisma.user.upsert({
        where: { email: adminEmail },
        update: { isActive: true, tokenVersion: 1, affiliation: 'PERSONAL' },
        create: {
          id: adminId,
          email: adminEmail,
          isEmailVerified: true,
          role: 'ADMIN',
          affiliation: 'PERSONAL',
          isActive: true,
          tokenVersion: 1,
          profile: {
            create: {
              fullName: `Loadtest Admin ${a}`,
            },
          },
          capabilities: {
            createMany: {
              data: [{ capability: 'ADMINISTRADOR' }, { capability: 'APROBADOR' }, { capability: 'PUBLICADOR' }],
            },
          },
        },
      });
      const adminRow = await prisma.user.findUniqueOrThrow({ where: { email: adminEmail }, select: { id: true } });
      admins.push({
        id: adminRow.id,
        email: adminEmail,
        ip: `10.200.250.${10 + a}`,
        token: signHs256Jwt(
          {
            id: adminRow.id,
            email: adminEmail,
            fullName: `Loadtest Admin ${a}`,
            affiliation: 'PERSONAL',
            permissions: ['ADMINISTRADOR', 'APROBADOR', 'PUBLICADOR'],
            role: 'ADMIN',
            tokenVersion: 1,
            isAuthorizedOrganizer: true,
            iat: nowSec,
            exp: expSec,
          },
          jwtSecret,
        ),
      });
    }
    const adminUser = admins[0];

    // Seed 320 distinct ESTUDIANTE users (meets SRS v3.0 MC-RNF-03 >= 300 concurrent users).
    const students: Array<{ id: string; email: string; token: string; ip: string }> = [];
    for (let i = 1; i <= STUDENT_USER_COUNT; i += 1) {
      const email = `loadtest.student.${i}@mail.escuelaing.edu.co`;
      const id = deterministicUuid('10000000-0000-4000-8000', i);
      await prisma.user.upsert({
        where: { email },
        update: { isActive: true, tokenVersion: 1 },
        create: {
          id,
          email,
          isEmailVerified: true,
          role: 'ESTUDIANTE',
          affiliation: 'ESTUDIANTE',
          isActive: true,
          tokenVersion: 1,
          profile: {
            create: {
              fullName: `Estudiante Carga ${i}`,
              semester: (i % 10) + 1,
            },
          },
        },
      });
      const row = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
      const octet3 = Math.floor(i / 250) + 1;
      const octet4 = (i % 250) + 1;
      students.push({
        id: row.id,
        email,
        ip: `10.200.${octet3}.${octet4}`,
        token: signHs256Jwt(
          {
            id: row.id,
            email,
            fullName: `Estudiante Carga ${i}`,
            affiliation: 'ESTUDIANTE',
            permissions: [],
            role: 'ESTUDIANTE',
            tokenVersion: 1,
            isAuthorizedOrganizer: false,
            iat: nowSec,
            exp: expSec,
          },
          jwtSecret,
        ),
      });
    }

    // Seed 220 active published events (meets SRS v3.0 MC-RNF-05 >= 200 active events).
    const baseMs = Date.now() + 2 * 24 * 60 * 60 * 1000;
    const eventIds: string[] = [];
    const writeEventIds: string[] = [];
    for (let i = 1; i <= ACTIVE_EVENT_COUNT; i += 1) {
      const eventId = deterministicUuid('20000000-0000-4000-8000', i);
      const building = buildings[i % buildings.length];
      const category = CATEGORIES[i % CATEGORIES.length];
      const startTime = new Date(baseMs + i * 60 * 60 * 1000);
      const endTime = new Date(startTime.getTime() + 2 * 60 * 60 * 1000);
      const isFeatured = i <= 10;

      await prisma.event.upsert({
        where: { id: eventId },
        update: {
          status: 'PUBLICADO',
          startTime,
          endTime,
          originalEndTime: endTime,
          maxCapacity: 5000,
          availableCapacity: 5000,
          requiresRegistration: true,
        },
        create: {
          id: eventId,
          title: `Evento Carga ${i} ${category}`,
          description: `Evento sintético de validación de carga PR-6.4 número ${i}.`,
          category,
          organizerId: adminUser.id,
          organizerName: 'Loadtest Admin',
          buildingId: building.id,
          specificLocation: `Salón Carga ${i}`,
          startTime,
          endTime,
          originalEndTime: endTime,
          status: 'PUBLICADO',
          accessType: 'LIBRE',
          isPublic: true,
          requiresRegistration: true,
          maxCapacity: 5000,
          availableCapacity: 5000,
          price: '0.00',
          tags: ['loadtest', category.toLowerCase()],
          modality: 'PRESENCIAL',
          isFeatured,
        },
      });
      eventIds.push(eventId);
      if (i <= 20) {
        writeEventIds.push(eventId);
      }
    }

    // Seed 1 dedicated contention event with strict maxCapacity = 20.
    const contentionEventId = deterministicUuid('30000000-0000-4000-8000', 1);
    const contentionBuilding = buildings[0];
    const contentionStart = new Date(baseMs + 30 * 24 * 60 * 60 * 1000);
    const contentionEnd = new Date(contentionStart.getTime() + 2 * 60 * 60 * 1000);
    await prisma.eventRegistration.deleteMany({ where: { eventId: contentionEventId } });
    await prisma.event.upsert({
      where: { id: contentionEventId },
      update: {
        status: 'PUBLICADO',
        startTime: contentionStart,
        endTime: contentionEnd,
        originalEndTime: contentionEnd,
        maxCapacity: CONTENTION_EVENT_CAPACITY,
        availableCapacity: CONTENTION_EVENT_CAPACITY,
        requiresRegistration: true,
      },
      create: {
        id: contentionEventId,
        title: 'Evento Contención Cupos PR-6.4',
        description: 'Evento sintético con cupo estricto de 20 plazas para prueba de contención concurrente.',
        category: 'ACADEMICO',
        organizerId: adminUser.id,
        organizerName: 'Loadtest Admin',
        buildingId: contentionBuilding.id,
        specificLocation: `Auditorio Contención ${randomUUID().slice(0, 8)}`,
        startTime: contentionStart,
        endTime: contentionEnd,
        originalEndTime: contentionEnd,
        status: 'PUBLICADO',
        accessType: 'LIBRE',
        isPublic: true,
        requiresRegistration: true,
        maxCapacity: CONTENTION_EVENT_CAPACITY,
        availableCapacity: CONTENTION_EVENT_CAPACITY,
        price: '0.00',
        tags: ['loadtest', 'contention'],
        modality: 'PRESENCIAL',
      },
    });

    // Clear prior loadtest registrations for a deterministic run baseline.
    await prisma.eventRegistration.deleteMany({
      where: { eventId: { in: writeEventIds } },
    });

    const fixtures = {
      generatedAt: new Date().toISOString(),
      activeEventCount: eventIds.length,
      studentUserCount: students.length,
      contentionEventId,
      contentionEventCapacity: CONTENTION_EVENT_CAPACITY,
      buildingCodes: buildings.map((b) => b.code),
      eventIds,
      writeEventIds,
      admin: admins[0],
      admins,
      students,
    };

    writeFileSync(outputPath, JSON.stringify(fixtures), { encoding: 'utf8', mode: 0o600 });
    console.log(
      `Seeded loadtest fixtures: events=${eventIds.length}, writeEvents=${writeEventIds.length}, students=${students.length}, contentionEvent=${contentionEventId} (maxCapacity=${CONTENTION_EVENT_CAPACITY}), buildings=${buildings.length}`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

void main();

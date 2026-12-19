import 'dotenv/config';
import { PrismaClient, ServiceType } from '@prisma/client';
import { Argon2PasswordHasher } from '../src/modules/auth/adapters/impl/argon2-password-hasher';

/**
 * Official idempotent campus seed for Escuela Colombiana de Ingeniería Julio Garavito.
 * Populates:
 * - Buildings Bloque A through L + Library (BLQ-J, BLQ-K, BLQ-L keep lat/lng null under BE-08)
 * - Classrooms and laboratories with official physical capacities (RN-020)
 * - Essential university services directory with schedules (RN-012, RF-SRV-01)
 * - Verified faculties and academic programs (RF-FAC-01, RF-PRO-01)
 * - Sports facilities (RF-MAP-04; CAN-MUL and GIM-CEN keep lat/lng null under BE-08)
 * - Persistent pedestrian navigation graph in campus_schema linked to real Building records (PR-3.10)
 */
const BUILDINGS = [
  { code: 'BLQ-A', name: 'Bloque A', description: 'Rectoría, Vicerrectoría, Admisiones y Registro Académico.', floorsCount: 3 },
  { code: 'BLQ-B', name: 'Bloque B', description: 'Aulas de clases magistrales y dependencias de Ciencias Básicas.', floorsCount: 3 },
  { code: 'BLQ-C', name: 'Bloque C', description: 'Decanatura de Ingeniería de Sistemas, Electrónica y Salas de Cómputo.', floorsCount: 3 },
  { code: 'BLQ-D', name: 'Bloque D', description: 'Decanatura de Ingeniería Civil, Laboratorios de Suelos e Hidráulica.', floorsCount: 3 },
  { code: 'BLQ-E', name: 'Bloque E', description: 'Ingeniería Industrial, Economía, Administración y Cafetería Central.', floorsCount: 3 },
  { code: 'BLQ-F', name: 'Bloque F', description: 'Centro de Innovación y Desarrollo (I+D+i), Robótica y Posgrados.', floorsCount: 4 },
  { code: 'BLQ-G', name: 'Bloque G', description: 'Aulas interactivas, salas de cómputo especializadas y laboratorios.', floorsCount: 3 },
  { code: 'BLQ-H', name: 'Bloque H', description: 'Laboratorios de Física, Química y Mecánica.', floorsCount: 3 },
  { code: 'BLQ-I', name: 'Bloque I', description: 'Centro de Idiomas y aulas multifuncionales.', floorsCount: 2 },
  { code: 'BLQ-J', name: 'Bloque J', description: 'Salas de estudio colaborativo y talleres de diseño.', floorsCount: 2 },
  { code: 'BLQ-K', name: 'Bloque K', description: 'Dirección de Bienestar Universitario y atención estudiantil.', floorsCount: 2 },
  { code: 'BLQ-L', name: 'Bloque L', description: 'Auditorio Principal y salas de conferencias magnas.', floorsCount: 2 },
  { code: 'BIB-LLR', name: 'Biblioteca Jorge Álvarez Lleras', description: 'Salas de estudio individual y grupal, hemeroteca y auditorio.', floorsCount: 3 },
];

/**
 * Verifiable provenance and coordinate scope for `COORDINATES` ([longitude, latitude] WGS84):
 * - Repository baseline (commit 957beac and cartographic reference in
 *   `eci-mycampus-web/src/lib/map/demo-data.ts`):
 *   - Buildings A-F (`BLQ-A`..`BLQ-F`), Library (`BIB-LLR`), Coliseo El Otoño (`COL-OTO`), and
 *     Soccer Field 11 (`CAN-FUT`): manually surveyed against campus satellite imagery
 *     using the map calibration tool (`/mapa?calibrar`).
 *   - Buildings G, H, and I (`BLQ-G`..`BLQ-I`): sourced from public OpenStreetMap base-map
 *     labels within the campus polygon.
 *   - Documented limitation (`BE-08`): none of these coordinate pairs come from official
 *     topographic CAD/GIS surveys signed by Physical Plant/IT; future official updates will
 *     overwrite these points with zero schema changes.
 * - Pending items lacking verifiable coordinates (`BE-08`, keep `latitude: null` and `longitude: null`):
 *   `BLQ-J`, `BLQ-K`, `BLQ-L`, `CAN-MUL`, and `GIM-CEN`.
 */
const COORDINATES: Record<string, [number, number]> = {
  'BLQ-A': [-74.04252, 4.78282],
  'BLQ-B': [-74.04262, 4.78306],
  'BLQ-C': [-74.04242, 4.78243],
  'BLQ-D': [-74.04345, 4.78329],
  'BLQ-E': [-74.04354, 4.78266],
  'BLQ-F': [-74.04334, 4.78364],
  'BLQ-G': [-74.04272, 4.78343],
  'BLQ-H': [-74.04498, 4.78173],
  'BLQ-I': [-74.04437, 4.78177],
  'BIB-LLR': [-74.04284, 4.783],
  'COL-OTO': [-74.04632, 4.78317],
  'CAN-FUT': [-74.04564, 4.78308],
};

/** Location fields for upsert. Leaves existing coordinates untouched when unknown. */
const location = (code: string) => {
  const point = COORDINATES[code];
  return point ? { latitude: point[1], longitude: point[0] } : {};
};

const PLACES = [
  { buildingCode: 'BLQ-A', name: 'Aula A-101', floor: 'Piso 1', maxPhysicalCapacity: 35, type: 'AULA' },
  { buildingCode: 'BLQ-A', name: 'Auditorio Rectoría', floor: 'Piso 2', maxPhysicalCapacity: 120, type: 'AUDITORIO' },
  { buildingCode: 'BLQ-B', name: 'Aula B-201', floor: 'Piso 2', maxPhysicalCapacity: 40, type: 'AULA' },
  { buildingCode: 'BLQ-B', name: 'Aula B-202', floor: 'Piso 2', maxPhysicalCapacity: 40, type: 'AULA' },
  { buildingCode: 'BLQ-C', name: 'Sala de Redes C-101', floor: 'Piso 1', maxPhysicalCapacity: 30, type: 'LABORATORIO' },
  { buildingCode: 'BLQ-C', name: 'Laboratorio de Software C-201', floor: 'Piso 2', maxPhysicalCapacity: 30, type: 'LABORATORIO' },
  { buildingCode: 'BLQ-D', name: 'Lab de Estructuras D-101', floor: 'Piso 1', maxPhysicalCapacity: 25, type: 'LABORATORIO' },
  { buildingCode: 'BLQ-E', name: 'Aula E-102', floor: 'Piso 1', maxPhysicalCapacity: 35, type: 'AULA' },
  { buildingCode: 'BLQ-F', name: 'Laboratorio de Robótica F-201', floor: 'Piso 2', maxPhysicalCapacity: 25, type: 'LABORATORIO' },
  { buildingCode: 'BLQ-L', name: 'Auditorio Principal L', floor: 'Piso 1', maxPhysicalCapacity: 450, type: 'AUDITORIO' },
  { buildingCode: 'BIB-LLR', name: 'Sala de Conferencias Hemeroteca', floor: 'Piso 2', maxPhysicalCapacity: 80, type: 'AUDITORIO' },
];

const SERVICES = [
  { buildingCode: 'BLQ-E', name: 'Cafetería Central', serviceType: ServiceType.CAFETERIA, operatingHours: '06:30 - 19:30', phone: '6683600 Ext. 101' },
  { buildingCode: 'BIB-LLR', name: 'Biblioteca General', serviceType: ServiceType.BIBLIOTECA, operatingHours: '07:00 - 21:00', phone: '6683600 Ext. 201' },
  { buildingCode: 'BLQ-K', name: 'Enfermería y Primeros Auxilios', serviceType: ServiceType.ENFERMERIA, operatingHours: '06:00 - 22:00', phone: '6683600 Ext. 301' },
  { buildingCode: 'BLQ-C', name: 'Centro de Fotocopiado e Impresiones Bloque C', serviceType: ServiceType.FOTOCOPIAS, operatingHours: '07:00 - 18:00', phone: '6683600 Ext. 401' },
  { buildingCode: 'BLQ-A', name: 'Oficina de Admisiones y Registro', serviceType: ServiceType.OFICINA, operatingHours: '08:00 - 17:00', phone: '6683600 Ext. 501' },
];

const SPORTS_FACILITIES = [
  { code: 'COL-OTO', name: 'Coliseo El Otoño', sportTypes: ['Baloncesto', 'Voleibol', 'Futsal'] },
  { code: 'CAN-FUT', name: 'Cancha de Fútbol 11', sportTypes: ['Fútbol', 'Ultimate'] },
  { code: 'CAN-MUL', name: 'Canchas Múltiples Exteriores', sportTypes: ['Baloncesto', 'Voleibol'] },
  { code: 'GIM-CEN', name: 'Gimnasio y Acondicionamiento Físico', sportTypes: ['Pesas', 'Crossfit'] },
];

const FACULTIES = [
  {
    name: 'Ingeniería de Sistemas',
    slug: 'ingenieria-de-sistemas',
    hexColor: '#8B0000',
    programs: [
      { name: 'Ingeniería de Sistemas', code: 'ESIS', degreeLevel: 'PREGRADO' },
      { name: 'Maestría en Gestión de Información', code: 'MSIS', degreeLevel: 'POSGRADO' },
    ],
  },
  {
    name: 'Ingeniería Electrónica',
    slug: 'ingenieria-electronica',
    hexColor: '#1E3A8A',
    programs: [
      { name: 'Ingeniería Electrónica', code: 'EELC', degreeLevel: 'PREGRADO' },
      { name: 'Ingeniería Biomédica', code: 'EBIO', degreeLevel: 'PREGRADO' },
    ],
  },
  {
    name: 'Ingeniería Civil',
    slug: 'ingenieria-civil',
    hexColor: '#D97706',
    programs: [
      { name: 'Ingeniería Civil', code: 'ECIV', degreeLevel: 'PREGRADO' },
      { name: 'Ingeniería Ambiental', code: 'EAMB', degreeLevel: 'PREGRADO' },
    ],
  },
  {
    name: 'Ingeniería Industrial',
    slug: 'ingenieria-industrial',
    hexColor: '#059669',
    programs: [
      { name: 'Ingeniería Industrial', code: 'EIND', degreeLevel: 'PREGRADO' },
    ],
  },
  {
    name: 'Economía y Administración',
    slug: 'economia-y-administracion',
    hexColor: '#7C3AED',
    programs: [
      { name: 'Economía', code: 'ECON', degreeLevel: 'PREGRADO' },
      { name: 'Administración de Empresas', code: 'EADM', degreeLevel: 'PREGRADO' },
    ],
  },
];

/**
 * Official undergraduate programs present in `eci-mycampus-web/src/lib/programs/programs.ts`
 * that are NOT yet inserted into `campus_schema.academic_programs` because the schema requires
 * a non-null `faculty_id` (`NOT NULL`), and neither the associated faculty, institutional code,
 * nor graduate programs beyond `MSIS` have a verified official source in the repository (`BE-08`).
 * Technical slugs originate strictly from public institutional URLs and do NOT represent codes.
 */
export const PENDING_UNDERGRADUATE_PROGRAMS_BE_08 = [
  { name: 'Ingeniería de Inteligencia Artificial', technicalSlug: 'ingenieria-de-inteligencia-artificial' },
  { name: 'Ingeniería de Ciberseguridad', technicalSlug: 'ingenieria-de-ciberseguridad' },
  { name: 'Ingeniería Eléctrica', technicalSlug: 'ingenieria-electrica' },
  { name: 'Ingeniería Estadística', technicalSlug: 'ingenieria-estadistica' },
  { name: 'Ingeniería en Biotecnología', technicalSlug: 'ingenieria-en-biotecnologia' },
  { name: 'Matemáticas', technicalSlug: 'matematicas' },
] as const;

const NAVIGATION_NODES: ReadonlyArray<{
  code: string;
  name: string;
  category: string;
  hasElevator: boolean;
  buildingCode: string | null;
}> = [
  { code: 'BLQ-A', name: 'Bloque A - Rectoría y Admisiones', category: 'ADMINISTRATIVO', hasElevator: true, buildingCode: 'BLQ-A' },
  { code: 'BLQ-B', name: 'Bloque B - Aulas y Ciencias Básicas', category: 'ACADEMICO', hasElevator: true, buildingCode: 'BLQ-B' },
  { code: 'BLQ-C', name: 'Bloque C - Ingeniería de Sistemas y Electrónica', category: 'ACADEMICO', hasElevator: true, buildingCode: 'BLQ-C' },
  { code: 'BLQ-D', name: 'Bloque D - Ingeniería Civil y Laboratorios', category: 'LABORATORIO', hasElevator: true, buildingCode: 'BLQ-D' },
  { code: 'BLQ-E', name: 'Bloque E - Industrial, Economía y Cafetería', category: 'SERVICIOS', hasElevator: false, buildingCode: 'BLQ-E' },
  { code: 'BLQ-F', name: 'Bloque F - Innovación, Robótica y Posgrados', category: 'INNOVACION', hasElevator: true, buildingCode: 'BLQ-F' },
  { code: 'BLQ-G', name: 'Bloque G - Aulas Interactivas y Laboratorios', category: 'LABORATORIO', hasElevator: true, buildingCode: 'BLQ-G' },
  { code: 'BLQ-H', name: 'Bloque H - Laboratorios de Física, Química y Mecánica', category: 'LABORATORIO', hasElevator: true, buildingCode: 'BLQ-H' },
  { code: 'BLQ-I', name: 'Bloque I - Centro de Idiomas y Aulas', category: 'ACADEMICO', hasElevator: false, buildingCode: 'BLQ-I' },
  { code: 'BLQ-L', name: 'Bloque L - Auditorio Principal', category: 'AUDITORIO', hasElevator: true, buildingCode: 'BLQ-L' },
  { code: 'BIB-LLR', name: 'Biblioteca Jorge Álvarez Lleras', category: 'BIBLIOTECA', hasElevator: true, buildingCode: 'BIB-LLR' },
  { code: 'PLAZOLETA', name: 'Plazoleta Central', category: 'ESPACIO_ABIERTO', hasElevator: true, buildingCode: null },
  { code: 'COLISEO', name: 'Coliseo Deportivo', category: 'DEPORTIVO', hasElevator: true, buildingCode: null },
];

export interface SeedNavigationEdgeInput {
  from: string;
  to: string;
  distanceMeters: number;
  accessible: boolean;
}

export const NAVIGATION_BIDIRECTIONAL_EDGES: ReadonlyArray<SeedNavigationEdgeInput> = [
  { from: 'BLQ-A', to: 'PLAZOLETA', distanceMeters: 50, accessible: true },
  { from: 'BLQ-B', to: 'PLAZOLETA', distanceMeters: 60, accessible: true },
  { from: 'BLQ-C', to: 'PLAZOLETA', distanceMeters: 40, accessible: true },
  { from: 'BLQ-D', to: 'BLQ-C', distanceMeters: 70, accessible: true },
  { from: 'BLQ-E', to: 'PLAZOLETA', distanceMeters: 35, accessible: true },
  { from: 'BLQ-F', to: 'BLQ-E', distanceMeters: 65, accessible: true },
  { from: 'BLQ-G', to: 'BLQ-F', distanceMeters: 80, accessible: true },
  { from: 'BLQ-H', to: 'BLQ-G', distanceMeters: 55, accessible: true },
  { from: 'BLQ-I', to: 'BLQ-H', distanceMeters: 90, accessible: false },
  { from: 'BLQ-L', to: 'BLQ-B', distanceMeters: 120, accessible: true },
  { from: 'BLQ-L', to: 'COLISEO', distanceMeters: 150, accessible: true },
  { from: 'BIB-LLR', to: 'PLAZOLETA', distanceMeters: 45, accessible: true },
  { from: 'COLISEO', to: 'BLQ-A', distanceMeters: 180, accessible: true },
];

const svgElementId = (code: string) => `ECI-${code}`;

export interface SeedAdmin {
  email: string;
  password: string;
}

export async function seedDatabase(prisma: PrismaClient, admin?: SeedAdmin): Promise<void> {
  await prisma.university.upsert({ where: { id: 'ECI' }, update: {}, create: {} });

  const buildingIdMap = new Map<string, string>();

  // Seed Buildings
  for (const building of BUILDINGS) {
    const record = await prisma.building.upsert({
      where: { code: building.code },
      update: {
        name: building.name,
        description: building.description,
        floorsCount: building.floorsCount,
        ...location(building.code),
      },
      create: {
        ...building,
        ...location(building.code),
        svgElementId: svgElementId(building.code),
      },
    });
    buildingIdMap.set(building.code, record.id);
  }

  // Seed Places / Classrooms
  for (const place of PLACES) {
    const buildingId = buildingIdMap.get(place.buildingCode);
    if (!buildingId) continue;

    const existing = await prisma.campusPlace.findFirst({
      where: { buildingId, name: place.name },
    });

    if (!existing) {
      await prisma.campusPlace.create({
        data: {
          buildingId,
          name: place.name,
          floor: place.floor,
          maxPhysicalCapacity: place.maxPhysicalCapacity,
          type: place.type,
          isActive: true,
        },
      });
    }
  }

  // Seed Services
  for (const srv of SERVICES) {
    const buildingId = buildingIdMap.get(srv.buildingCode);
    if (!buildingId) continue;

    const existing = await prisma.campusService.findFirst({
      where: { buildingId, name: srv.name },
    });

    if (!existing) {
      await prisma.campusService.create({
        data: {
          buildingId,
          name: srv.name,
          serviceType: srv.serviceType,
          operatingHours: srv.operatingHours,
          phone: srv.phone,
          isActive: true,
        },
      });
    }
  }

  // Seed Sports Facilities
  for (const facility of SPORTS_FACILITIES) {
    await prisma.sportsFacility.upsert({
      where: { code: facility.code },
      update: {
        name: facility.name,
        sportTypes: facility.sportTypes,
        ...location(facility.code),
      },
      create: { ...facility, ...location(facility.code), svgElementId: svgElementId(facility.code) },
    });
  }

  // Seed Faculties and Programs
  for (const faculty of FACULTIES) {
    const facRecord = await prisma.faculty.upsert({
      where: { slug: faculty.slug },
      update: {
        name: faculty.name,
        hexColor: faculty.hexColor,
      },
      create: {
        name: faculty.name,
        slug: faculty.slug,
        hexColor: faculty.hexColor,
      },
    });

    for (const prog of faculty.programs) {
      await prisma.academicProgram.upsert({
        where: { code: prog.code },
        update: {
          name: prog.name,
          degreeLevel: prog.degreeLevel,
          facultyId: facRecord.id,
        },
        create: {
          name: prog.name,
          code: prog.code,
          degreeLevel: prog.degreeLevel,
          facultyId: facRecord.id,
          isActive: true,
        },
      });
    }
  }

  // Seeding and safe reconciliation of the Campus Navigation Graph (PR-3.10)
  await reconcileNavigationGraph(prisma, buildingIdMap);

  if (admin) await seedAdmin(prisma, admin);
}

/**
 * Reconciles seed-owned nodes and edges (`isSeedManaged = true`):
 * - Upserts all nodes declared in `NAVIGATION_NODES` without deleting custom nodes.
 * - Updates existing edges already owned by the seed (`isSeedManaged = true`).
 * - Creates missing seed edges (`isSeedManaged = true`) idempotently (`skipDuplicates`) so
 *   an existing manually managed edge (`isSeedManaged = false`) between the same nodes
 *   preserves manual ownership and attributes without being overwritten or claimed.
 * - Deletes only seed-managed edges (`isSeedManaged = true`) absent from `bidirectionalEdges`,
 *   leaving custom nodes and manually managed edges (`isSeedManaged = false`) intact.
 */
export async function reconcileNavigationGraph(
  prisma: PrismaClient,
  buildingIdMap: ReadonlyMap<string, string>,
  bidirectionalEdges: ReadonlyArray<SeedNavigationEdgeInput> = NAVIGATION_BIDIRECTIONAL_EDGES,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const navNodeMap = new Map<string, { id: string; name: string }>();
    for (const node of NAVIGATION_NODES) {
      const buildingId = node.buildingCode ? buildingIdMap.get(node.buildingCode) ?? null : null;
      const persistedNode = await tx.navigationNode.upsert({
        where: { code: node.code },
        update: {
          name: node.name,
          category: node.category,
          hasElevator: node.hasElevator,
          buildingId,
          isActive: true,
        },
        create: {
          code: node.code,
          name: node.name,
          category: node.category,
          hasElevator: node.hasElevator,
          buildingId,
          isActive: true,
        },
      });
      navNodeMap.set(node.code, { id: persistedNode.id, name: persistedNode.name });
    }

    const desiredEdgeKeys = new Set<string>();
    for (const edge of bidirectionalEdges) {
      const fromNode = navNodeMap.get(edge.from);
      const toNode = navNodeMap.get(edge.to);
      if (!fromNode || !toNode) continue;

      const pairs = [
        { source: fromNode, target: toNode },
        { source: toNode, target: fromNode },
      ];
      for (const pair of pairs) {
        desiredEdgeKeys.add(`${pair.source.id}::${pair.target.id}`);
        const instruction = `Avanza ${edge.distanceMeters}m hacia ${pair.target.name}.`;

        // Update only edges already owned by the seed; never hijack manual edges (isSeedManaged=false).
        const updatedSeedEdge = await tx.navigationEdge.updateMany({
          where: {
            fromNodeId: pair.source.id,
            toNodeId: pair.target.id,
            isSeedManaged: true,
          },
          data: {
            distanceMeters: edge.distanceMeters,
            accessible: edge.accessible,
            instruction,
          },
        });

        if (updatedSeedEdge.count === 0) {
          await tx.navigationEdge.createMany({
            data: [
              {
                fromNodeId: pair.source.id,
                toNodeId: pair.target.id,
                distanceMeters: edge.distanceMeters,
                accessible: edge.accessible,
                instruction,
                isSeedManaged: true,
              },
            ],
            skipDuplicates: true,
          });
        }
      }
    }

    const existingSeedManaged = await tx.navigationEdge.findMany({
      where: { isSeedManaged: true },
      select: { id: true, fromNodeId: true, toNodeId: true },
    });

    const obsoleteSeedEdgeIds = existingSeedManaged
      .filter((edge) => !desiredEdgeKeys.has(`${edge.fromNodeId}::${edge.toNodeId}`))
      .map((edge) => edge.id);

    if (obsoleteSeedEdgeIds.length > 0) {
      await tx.navigationEdge.deleteMany({
        where: {
          id: { in: obsoleteSeedEdgeIds },
          isSeedManaged: true,
        },
      });
    }
  });
}

/** Reproducible administrative account bootstrap. */
async function seedAdmin(prisma: PrismaClient, admin: SeedAdmin): Promise<void> {
  const email = admin.email.toLowerCase();
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) return;

  await prisma.user.create({
    data: {
      email,
      passwordHash: await new Argon2PasswordHasher().hash(admin.password),
      role: 'ADMIN',
      affiliation: 'PERSONAL',
      isEmailVerified: true,
      profile: { create: { fullName: 'Administración ECI-MyCampus', isAuthorizedOrganizer: true } },
      capabilities: {
        create: [
          { capability: 'ADMINISTRADOR' },
          { capability: 'APROBADOR' },
          { capability: 'PUBLICADOR' },
        ],
      },
    },
  });
}

function adminFromEnv(env: NodeJS.ProcessEnv): SeedAdmin | undefined {
  const { SEED_ADMIN_EMAIL: email, SEED_ADMIN_PASSWORD: password } = env;
  if (!email && !password) return undefined;
  if (!email || !password || password.length < 12) {
    throw new Error('[seed] Set both SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD (minimum 12 characters), or omit both.');
  }
  return { email, password };
}

async function main(): Promise<void> {
  const admin = adminFromEnv(process.env);
  const prisma = new PrismaClient();
  try {
    await seedDatabase(prisma, admin);
    console.log(`[seed] Official campus catalog ready${admin ? ` and administrator ${admin.email} verified` : ''}.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

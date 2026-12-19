import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { seedDatabase } from '../../prisma/seed';
import { PrismaAnalyticsRepository } from '../../src/modules/analytics/repositories/prisma/prisma-analytics.repository';
import { PrismaAuditRepository } from '../../src/modules/audit/repositories/prisma/prisma-audit.repository';
import { PrismaAuditRetentionRepository } from '../../src/modules/audit/repositories/prisma/prisma-audit-retention.repository';
import { UserEntityMapper } from '../../src/modules/auth/mappers/user-entity.mapper';
import { User, UserProfile } from '../../src/modules/auth/models/domain/user';
import { PrismaAuthTokenCleanupRepository } from '../../src/modules/auth/repositories/prisma/prisma-auth-token-cleanup.repository';
import { PrismaRefreshTokenRepository } from '../../src/modules/auth/repositories/prisma/prisma-refresh-token.repository';
import { PrismaUserRepository } from '../../src/modules/auth/repositories/prisma/prisma-user.repository';
import { CampusEntityMapper } from '../../src/modules/campus/mappers/campus-entity.mapper';
import { Building, CampusPlace, CampusService } from '../../src/modules/campus/models/domain/building';
import { SportsFacility } from '../../src/modules/campus/models/domain/sports';
import { PrismaCampusRepository } from '../../src/modules/campus/repositories/prisma/prisma-campus.repository';
import { PrismaNavigationRepository } from '../../src/modules/campus/repositories/prisma/prisma-navigation.repository';
import { PrismaCheckinRepository } from '../../src/modules/checkin/repositories/prisma/prisma-checkin.repository';
import { EventEntityMapper } from '../../src/modules/events/mappers/event-entity.mapper';
import { Event } from '../../src/modules/events/models/domain/event';
import { PrismaEventMaintenanceRepository } from '../../src/modules/events/repositories/prisma/prisma-event-maintenance.repository';
import { PrismaEventReportRepository } from '../../src/modules/events/repositories/prisma/prisma-event-report.repository';
import { PrismaEventRepository } from '../../src/modules/events/repositories/prisma/prisma-event.repository';
import { PrismaRegistrationRepository as PrismaEventsRegistrationReadRepository } from '../../src/modules/events/repositories/prisma/prisma-registration.repository';
import { PrismaModerationRepository } from '../../src/modules/moderation/repositories/prisma/prisma-moderation.repository';
import { PrismaBackgroundJobLockRepository } from '../../src/modules/notifications/repositories/prisma/prisma-background-job-lock.repository';
import { PrismaNotificationRepository } from '../../src/modules/notifications/repositories/prisma/prisma-notification.repository';
import { PrismaTransactionalOutboxWriter } from '../../src/modules/notifications/repositories/prisma/prisma-transactional-outbox.writer';
import { PrismaQaRepository } from '../../src/modules/qa/repositories/prisma/prisma-qa.repository';
import { PrismaRadarRepository } from '../../src/modules/radar/repositories/prisma/prisma-radar.repository';
import { PrismaRegistrationRepository } from '../../src/modules/registrations/repositories/prisma/prisma-registration.repository';
import { PrismaUserProfileRepository } from '../../src/modules/users/repositories/prisma/prisma-user-profile.repository';
import { PrismaUnitOfWork } from '../../src/shared/database/prisma-unit-of-work';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InvalidStateException,
  ResourceNotFoundException,
  UnauthorizedException,
} from '../../src/shared/errors/app.exception';
import { runWithCorrelationContext } from '../../src/shared/utils/request-context';
import {
  isContainerHarnessRequired,
  isDockerAvailable,
  startPgBouncerTestHarness,
  type PgBouncerHarness,
} from '../helpers/pgbouncer-harness';

const shouldRun = isContainerHarnessRequired() || isDockerAvailable();

if (isContainerHarnessRequired() && !isDockerAvailable()) {
  throw new Error(
    'Docker is required when CI=true or REQUIRE_PGBOUNCER_TESTS=true to run PR-5.3 Testcontainers repository suite.',
  );
}

describe.skipIf(!shouldRun)('PR-5.3: Full 12/12 Prisma repositories integration suite (PostgreSQL 16 + PgBouncer)', () => {
  let harness: PgBouncerHarness;
  let appPrisma: PrismaClient;
  let adminPrisma: PrismaClient;
  let unitOfWork: PrismaUnitOfWork;

  const TRUNCATE_SQL = `
    TRUNCATE
      events_schema.notification_outbox,
      events_schema.in_app_notifications,
      events_schema.background_job_locks,
      events_schema.event_questions,
      events_schema.event_reports,
      events_schema.event_favorites,
      events_schema.event_registrations,
      events_schema.events,
      auth_schema.audit_logs,
      auth_schema.refresh_tokens,
      auth_schema.user_capabilities,
      auth_schema.user_profiles,
      auth_schema.users,
      campus_schema.navigation_edges,
      campus_schema.navigation_nodes,
      campus_schema.academic_programs,
      campus_schema.sports_facilities,
      campus_schema.campus_services,
      campus_schema.campus_places,
      campus_schema.buildings,
      campus_schema.faculties,
      campus_schema.universities
    CASCADE
  `;

  beforeAll(async () => {
    harness = await startPgBouncerTestHarness();
    adminPrisma = harness.createDirectPrismaClient('admin');
    appPrisma = harness.createAppPrismaClient();
    await adminPrisma.$connect();
    await appPrisma.$connect();
    unitOfWork = new PrismaUnitOfWork(appPrisma);
  }, 120_000);

  afterAll(async () => {
    await appPrisma?.$disconnect().catch(() => undefined);
    await adminPrisma?.$disconnect().catch(() => undefined);
    await harness?.stop();
  }, 120_000);

  beforeEach(async () => {
    await adminPrisma.$executeRawUnsafe(TRUNCATE_SQL);
    await seedDatabase(adminPrisma);
  });

  const seedTestUser = async (params: {
    id?: string;
    email?: string;
    role?: 'ESTUDIANTE' | 'DOCENTE' | 'ADMIN' | 'MODERADOR';
    affiliation?: 'ESTUDIANTE' | 'PERSONAL';
    facultyId?: string | null;
    fullName?: string;
    isActive?: boolean;
    withProfile?: boolean;
  } = {}) => {
    const id = params.id ?? randomUUID();
    const affiliation = params.affiliation ?? 'ESTUDIANTE';
    const role = params.role ?? 'ESTUDIANTE';
    const email = params.email ?? `${id}@${affiliation === 'PERSONAL' ? 'escuelaing.edu.co' : 'mail.escuelaing.edu.co'}`;
    const user = await appPrisma.user.create({
      data: {
        id,
        email,
        role,
        affiliation,
        isActive: params.isActive ?? true,
        isEmailVerified: true,
        ...(params.withProfile === false
          ? {}
          : {
              profile: {
                create: {
                  fullName: params.fullName ?? `User ${id.slice(0, 6)}`,
                  facultyId: params.facultyId ?? null,
                  academicProgram: 'Ingeniería de Sistemas',
                  interests: ['tecnologia'],
                  habeasDataAcceptedAt: new Date(),
                },
              },
            }),
      },
      include: { profile: true },
    });
    return user;
  };

  const getBuildingAndFaculty = async () => {
    const building = await appPrisma.building.findUniqueOrThrow({ where: { code: 'BLQ-A' } });
    const faculty = await appPrisma.faculty.findFirstOrThrow({ where: { isActive: true } });
    const otherFaculty = await appPrisma.faculty.findFirstOrThrow({
      where: { isActive: true, id: { not: faculty.id } },
    });
    return { building, faculty, otherFaculty };
  };

  const createPublishedEvent = async (params: {
    organizerId: string;
    buildingId: string;
    facultyId?: string | null;
    status?: 'BORRADOR' | 'PENDIENTE_APROBACION' | 'PUBLICADO' | 'RECHAZADO' | 'CANCELADO';
    accessType?: 'LIBRE' | 'REGISTRO_PREVIO' | 'EXCLUSIVO_FACULTAD';
    requiresRegistration?: boolean;
    maxCapacity?: number | null;
    availableCapacity?: number | null;
    startTime?: Date;
    endTime?: Date;
    specificLocation?: string;
    title?: string;
  }) => {
    const startTime = params.startTime ?? new Date(Date.now() + 2 * 3_600_000);
    const endTime = params.endTime ?? new Date(startTime.getTime() + 2 * 3_600_000);
    return appPrisma.event.create({
      data: {
        title: params.title ?? `Event ${randomUUID().slice(0, 8)}`,
        description: 'Real PostgreSQL repository integration event',
        category: 'ACADEMICO',
        facultyId: params.facultyId ?? null,
        organizerId: params.organizerId,
        organizerName: 'Test Organizer',
        buildingId: params.buildingId,
        specificLocation: params.specificLocation ?? `Room ${randomUUID().slice(0, 6)}`,
        startTime,
        endTime,
        originalEndTime: endTime,
        status: params.status ?? 'PUBLICADO',
        accessType: params.accessType ?? 'REGISTRO_PREVIO',
        price: 0,
        isPublic: true,
        requiresRegistration: params.requiresRegistration ?? true,
        maxCapacity: params.maxCapacity === undefined ? 10 : params.maxCapacity,
        availableCapacity: params.availableCapacity === undefined ? 10 : params.availableCapacity,
        modality: 'PRESENCIAL',
        tags: ['integration', 'pr53'],
      },
    });
  };

  it('audit: covers PrismaAuditRepository filters/pagination and PrismaAuditRetentionRepository batching', async () => {
    const auditRepo = new PrismaAuditRepository(appPrisma);
    const retentionRepo = new PrismaAuditRetentionRepository(appPrisma);
    const actorA = await seedTestUser();
    const actorB = await seedTestUser();

    const oldDate = new Date('2025-01-10T10:00:00.000Z');
    const midDate = new Date('2026-06-15T10:00:00.000Z');
    const recentDate = new Date('2026-12-01T10:00:00.000Z');

    await appPrisma.auditLog.createMany({
      data: [
        {
          actorId: actorA.id,
          action: 'OLD_ACTION',
          targetEntity: 'User',
          targetId: 't-1',
          payload: { step: 1 },
          ipAddress: '127.0.0.1',
          createdAt: oldDate,
        },
        {
          actorId: actorA.id,
          action: 'TARGET_ACTION',
          targetEntity: 'Event',
          targetId: 't-2',
          payload: { step: 2 },
          ipAddress: '127.0.0.1',
          createdAt: midDate,
        },
        {
          actorId: actorB.id,
          action: 'RECENT_ACTION',
          targetEntity: 'Event',
          targetId: 't-3',
          payload: { step: 3 },
          ipAddress: '127.0.0.1',
          createdAt: recentDate,
        },
      ],
    });

    const filtered = await auditRepo.findPaginated({
      actorId: actorA.id,
      targetEntity: 'Event',
      action: 'TARGET_ACTION',
      dateFrom: '2026-06-01T00:00:00.000Z',
      dateTo: '2026-07-01T00:00:00.000Z',
      page: 1,
      limit: 10,
    });
    expect(filtered.total).toBe(1);
    expect(filtered.items[0].targetId).toBe('t-2');
    expect(filtered.totalPages).toBe(1);

    const empty = await auditRepo.findPaginated({
      actorId: 'missing-actor',
      page: 1,
      limit: 10,
    });
    expect(empty.total).toBe(0);
    expect(empty.totalPages).toBe(1);

    const deletedCount = await retentionRepo.purgeExpiredAuditLogsBatch(new Date('2026-01-01T00:00:00.000Z'), 1);
    expect(deletedCount).toBe(1);
    expect(await appPrisma.auditLog.count()).toBe(2);
    expect(await appPrisma.auditLog.findFirst({ where: { action: 'OLD_ACTION' } })).toBeNull();
  });

  it('auth: covers PrismaUserRepository CRUD, tokens, Microsoft sync, concurrent bootstrap, and audit', async () => {
    const userRepo = new PrismaUserRepository(appPrisma, new UserEntityMapper());
    const refreshRepo = new PrismaRefreshTokenRepository(appPrisma);
    const cleanupRepo = new PrismaAuthTokenCleanupRepository(appPrisma);

    const bootstrapEmails = ['boot.one@escuelaing.edu.co', 'boot.two@escuelaing.edu.co'];
    const mkBootstrapUser = (email: string) =>
      new User({
        email,
        affiliation: 'PERSONAL',
        isActive: true,
        isEmailVerified: true,
        capabilities: [],
        profile: new UserProfile({
          fullName: `Bootstrap ${email}`,
          facultyId: null,
          academicProgram: null,
          interests: [],
          avatarUrl: null,
          habeasDataAcceptedAt: new Date(),
        }),
      });

    // Concurrent bootstrap attempts serialize via pg_advisory_xact_lock: only one gains ADMINISTRADOR
    const [bootA, bootB] = await Promise.all([
      userRepo.create(mkBootstrapUser(bootstrapEmails[0]), { bootstrapAdminEmails: bootstrapEmails }),
      userRepo.create(mkBootstrapUser(bootstrapEmails[1]), { bootstrapAdminEmails: bootstrapEmails }),
    ]);
    const adminBoots = [bootA, bootB].filter((u) => u.capabilities.includes('ADMINISTRADOR'));
    expect(adminBoots).toHaveLength(1);

    expect(await userRepo.existsByEmail(bootA.email.toUpperCase())).toBe(true);
    expect(await userRepo.existsByEmail('nobody@mail.escuelaing.edu.co')).toBe(false);
    expect((await userRepo.findByEmail(bootA.email.toUpperCase()))?.id).toBe(bootA.id);
    expect((await userRepo.findById(bootA.id!))?.id).toBe(bootA.id);
    expect(await userRepo.findById('missing-user-id')).toBeNull();
    expect(await userRepo.findSessionStateById('missing-user-id')).toBeNull();
    expect((await userRepo.findSessionStateById(bootA.id!))?.isActive).toBe(true);

    // Create user without profile, then upsert profile via update()
    const noProfile = await userRepo.create(
      new User({
        email: 'plain.student@mail.escuelaing.edu.co',
        affiliation: 'ESTUDIANTE',
        isActive: true,
        isEmailVerified: false,
        profile: null,
      }),
    );
    expect(noProfile.profile).toBeNull();

    await expect(
      userRepo.update(
        new User({
          email: 'no-id@mail.escuelaing.edu.co',
          isActive: true,
          isEmailVerified: true,
        }),
      ),
    ).rejects.toThrow(/Cannot update user without a persisted id/);

    const updatedWithProfile = await userRepo.update(
      new User({
        id: noProfile.id,
        email: noProfile.email,
        affiliation: 'ESTUDIANTE',
        isActive: true,
        isEmailVerified: false,
        profile: new UserProfile({
          fullName: 'Created Via Upsert',
          facultyId: null,
          academicProgram: 'Matemáticas',
          interests: ['algebra'],
          avatarUrl: null,
          habeasDataAcceptedAt: new Date(),
        }),
      }),
    );
    expect(updatedWithProfile.profile?.fullName).toBe('Created Via Upsert');

    // Password reset and email verification tokens (expired vs active)
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 300_000);

    await userRepo.updateLockout(noProfile.id!, 4, future);
    await userRepo.setPasswordResetToken(noProfile.id!, 'expired-reset', past);
    expect(await userRepo.findByPasswordResetToken('expired-reset')).toBeNull();
    await userRepo.setPasswordResetToken(noProfile.id!, 'valid-reset', future);
    expect((await userRepo.findByPasswordResetToken('valid-reset'))?.id).toBe(noProfile.id);
    await userRepo.updatePassword(noProfile.id!, 'new-argon2-hash');
    expect(await userRepo.findByPasswordResetToken('valid-reset')).toBeNull();
    await userRepo.clearPasswordResetToken(noProfile.id!);

    await userRepo.setEmailVerificationToken(noProfile.id!, 'expired-verify', past);
    expect(await userRepo.findByEmailVerificationToken('expired-verify')).toBeNull();
    await unitOfWork.execute(async (tx) => {
      await userRepo.setEmailVerificationToken(noProfile.id!, 'valid-verify', future, tx);
      await userRepo.logAudit(
        {
          actorId: noProfile.id!,
          action: 'EMAIL_VERIFICATION_ISSUED',
          targetEntity: 'User',
          targetId: noProfile.id!,
          payload: { ok: true },
          ipAddress: '127.0.0.1',
        },
        tx,
      );
    });
    expect((await userRepo.findByEmailVerificationToken('valid-verify'))?.id).toBe(noProfile.id);
    await userRepo.markEmailAsVerified(noProfile.id!, 'PERSONAL', 'DOCENTE');
    const verified = await userRepo.findById(noProfile.id!);
    expect(verified?.isEmailVerified).toBe(true);
    expect(verified?.affiliation).toBe('PERSONAL');
    expect(verified?.role).toBe('DOCENTE');

    // syncMicrosoftSignIn on account links OID/tenant and can bootstrap when 0 active admins exist
    await appPrisma.userCapability.deleteMany({ where: { capability: 'ADMINISTRADOR' } });
    const synced = await userRepo.syncMicrosoftSignIn({
      userId: noProfile.id!,
      microsoftOid: 'oid-pr53-sync',
      microsoftTenantId: 'tenant-pr53',
      affiliation: 'PERSONAL',
      lastLoginAt: new Date(),
      bootstrapAdminEmails: [noProfile.email],
    });
    expect(synced.microsoftOid).toBe('oid-pr53-sync');
    expect(synced.capabilities).toContain('ADMINISTRADOR');
    expect((await userRepo.findByMicrosoftOid('oid-pr53-sync'))?.id).toBe(noProfile.id);

    // Refresh token + expired token cleanup smoke against real PgBouncer
    await refreshRepo.create({
      userId: noProfile.id!,
      tokenHash: `hash-${randomUUID()}`,
      expiresAt: past,
      sessionStartedAt: past,
      absoluteExpiresAt: past,
    });
    expect(await cleanupRepo.deleteExpiredRefreshTokensBatch(new Date(), 10)).toBe(1);
  });

  it('campus: covers full Building, Place, Service, Faculty, SportsFacility (incl. P2002), Program, and Navigation flows', async () => {
    const campusRepo = new PrismaCampusRepository(appPrisma, new CampusEntityMapper());
    const navRepo = new PrismaNavigationRepository(appPrisma);
    const organizer = await seedTestUser({ fullName: 'Campus Admin' });

    const createdBuilding = await campusRepo.createBuilding(
      new Building({
        code: 'BLQ-Z',
        name: 'Bloque Z',
        description: 'Integration test building',
        svgElementId: 'svg-blq-z',
        imageUrl: null,
        floorsCount: 2,
        academicInfo: 'Lab zone',
        latitude: 4.78,
        longitude: -74.04,
        isActive: true,
      }),
    );
    expect(createdBuilding.id).toBeDefined();
    expect((await campusRepo.findAllBuildings()).length).toBeGreaterThanOrEqual(14);
    expect((await campusRepo.findActiveBuildings()).some((b) => b.code === 'BLQ-Z')).toBe(true);
    expect((await campusRepo.findBuildingByIdOrCode(createdBuilding.id!))?.code).toBe('BLQ-Z');
    expect((await campusRepo.findBuildingByIdOrCode('BLQ-Z'))?.id).toBe(createdBuilding.id);
    expect((await campusRepo.findBuildingByIdOrCode('svg-blq-z'))?.id).toBe(createdBuilding.id);
    expect(await campusRepo.findBuildingByIdOrCode('does-not-exist')).toBeNull();

    const updatedBuilding = await campusRepo.updateBuilding(createdBuilding.id!, { name: 'Bloque Z Updated' });
    expect(updatedBuilding.name).toBe('Bloque Z Updated');
    expect((await campusRepo.updateBuildingStatus(createdBuilding.id!, false)).isActive).toBe(false);
    expect((await campusRepo.updateBuildingStatus(createdBuilding.id!, true)).isActive).toBe(true);

    // Places
    const place = await campusRepo.createPlace(
      new CampusPlace({
        buildingId: createdBuilding.id!,
        name: 'Lab Z-101',
        floor: '1',
        maxPhysicalCapacity: 40,
        type: 'LABORATORIO',
        isActive: true,
      }),
    );
    await createPublishedEvent({
      organizerId: organizer.id,
      buildingId: createdBuilding.id!,
      specificLocation: 'lab z-101',
    });
    expect(await campusRepo.countFutureEventsInBuilding(createdBuilding.id!)).toBe(1);
    expect(await campusRepo.countFutureEventsInPlace(createdBuilding.id!, 'LAB Z-101')).toBe(1);
    expect(
      (await campusRepo.findActivePlaces({ buildingId: createdBuilding.id!, type: 'LABORATORIO', minCapacity: 30 }))
        .length,
    ).toBe(1);
    expect((await campusRepo.findPlaceById(place.id!))?.name).toBe('Lab Z-101');
    expect(await campusRepo.findPlaceById('missing-place')).toBeNull();
    expect((await campusRepo.updatePlace(place.id!, { maxPhysicalCapacity: 50 })).maxPhysicalCapacity).toBe(50);
    expect((await campusRepo.updatePlaceStatus(place.id!, false)).isActive).toBe(false);

    // Services
    const service = await campusRepo.createService(
      new CampusService({
        name: 'Cafetería Z',
        serviceType: 'CAFETERIA',
        operatingHours: '07:00-18:00',
        phone: '6016683600',
        buildingId: createdBuilding.id!,
        isActive: true,
      }),
    );
    expect(
      (await campusRepo.findActiveServices({ serviceType: 'CAFETERIA', buildingId: createdBuilding.id! }))[0]
        .buildingName,
    ).toBe('Bloque Z Updated');
    expect((await campusRepo.findServiceById(service.id!))?.name).toBe('Cafetería Z');
    expect(await campusRepo.findServiceById('missing-service')).toBeNull();
    expect((await campusRepo.updateService(service.id!, { name: 'Cafetería Z2' })).name).toBe('Cafetería Z2');
    await campusRepo.deleteService(service.id!);
    expect(await campusRepo.findServiceById(service.id!)).toBeNull();

    // Faculties and programs
    const faculties = await campusRepo.findActiveFaculties();
    expect(faculties.length).toBeGreaterThanOrEqual(5);
    expect((await campusRepo.findFacultyById(faculties[0].id!))?.id).toBe(faculties[0].id);
    expect(await campusRepo.findFacultyById('missing-faculty')).toBeNull();
    const programs = await campusRepo.findAcademicPrograms({
      activeOnly: false,
      facultyId: faculties[0].id!,
      degreeLevel: 'PREGRADO',
    });
    expect(Array.isArray(programs)).toBe(true);

    // Sports facilities + P2002 ConflictException + transactional audit log
    const sportA = await unitOfWork.execute(async (tx) => {
      const created = await campusRepo.createSportsFacility(
        new SportsFacility({
          code: 'DEP-Z1',
          name: 'Cancha Z1',
          sportTypes: ['TENIS'],
          svgElementId: 'svg-dep-z1',
          latitude: null,
          longitude: null,
          isActive: true,
        }),
        tx,
      );
      await campusRepo.logAudit(
        {
          actorId: organizer.id,
          action: 'SPORTS_CREATED',
          targetEntity: 'SportsFacility',
          targetId: created.id!,
          payload: { code: created.code },
          ipAddress: '127.0.0.1',
        },
        tx,
      );
      return created;
    });
    const sportB = await campusRepo.createSportsFacility(
      new SportsFacility({
        code: 'DEP-Z2',
        name: 'Cancha Z2',
        sportTypes: ['FUTBOL'],
        svgElementId: 'svg-dep-z2',
        isActive: true,
      }),
    );

    expect((await campusRepo.findActiveSportsFacilities()).some((s) => s.code === 'DEP-Z1')).toBe(true);
    expect((await campusRepo.findSportsFacilityById(sportA.id!))?.code).toBe('DEP-Z1');
    expect(await campusRepo.findSportsFacilityById('missing-sport')).toBeNull();
    expect(await campusRepo.findSportsFacilityByCodeOrSvgId('DEP-Z1', 'other', sportA.id!)).toBeNull();
    expect((await campusRepo.findSportsFacilityByCodeOrSvgId('DEP-Z1', 'other'))?.id).toBe(sportA.id);

    await expect(
      campusRepo.createSportsFacility(
        new SportsFacility({
          code: 'DEP-Z1',
          name: 'Duplicate',
          sportTypes: ['TENIS'],
          svgElementId: 'svg-dep-dup',
          isActive: true,
        }),
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    await expect(campusRepo.updateSportsFacility(sportB.id!, { code: 'DEP-Z1' })).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect((await campusRepo.updateSportsFacility(sportB.id!, { name: 'Cancha Z2 Renovada' })).name).toBe(
      'Cancha Z2 Renovada',
    );

    const navGraph = await navRepo.findActiveGraph();
    expect(navGraph.nodes.length).toBeGreaterThan(0);
    expect(navGraph.edges.length).toBeGreaterThan(0);
  });

  it('events: covers PrismaEventReportRepository, events/PrismaRegistrationRepository, and PrismaEventRepository edges', async () => {
    const mapper = new EventEntityMapper();
    const eventRepo = new PrismaEventRepository(appPrisma, mapper);
    const reportRepo = new PrismaEventReportRepository(appPrisma, mapper);
    const eventsRegRepo = new PrismaEventsRegistrationReadRepository(appPrisma, mapper);
    const maintenanceRepo = new PrismaEventMaintenanceRepository(appPrisma, mapper);

    const { building } = await getBuildingAndFaculty();
    const organizer = await seedTestUser();
    const r1 = await seedTestUser();
    const r2 = await seedTestUser();
    const r3 = await seedTestUser();

    const published = await createPublishedEvent({
      organizerId: organizer.id,
      buildingId: building.id,
      specificLocation: 'Auditorium PR53',
      status: 'PUBLICADO',
    });
    const draft = await createPublishedEvent({
      organizerId: organizer.id,
      buildingId: building.id,
      specificLocation: 'Room Draft',
      status: 'BORRADOR',
    });
    const pending = await createPublishedEvent({
      organizerId: organizer.id,
      buildingId: building.id,
      specificLocation: 'Room Pending',
      status: 'PENDIENTE_APROBACION',
      startTime: new Date(Date.now() - 10 * 60_000),
      endTime: new Date(Date.now() + 60 * 60_000),
    });

    // Event reads + overlap + transitionStatus guards
    expect(await eventRepo.countPendingProposalsByOrganizer(organizer.id)).toBe(1);
    expect((await eventRepo.findByOrganizer(organizer.id)).length).toBe(3);
    expect((await eventRepo.findByOrganizer(organizer.id, 'PUBLICADO')).length).toBe(1);
    expect(
      (
        await eventRepo.findOverlappingEvents(
          building.id,
          'auditorium pr53',
          published.startTime,
          published.endTime,
        )
      ).length,
    ).toBe(1);
    expect(
      (
        await eventRepo.findOverlappingEvents(
          building.id,
          'auditorium pr53',
          published.startTime,
          published.endTime,
          published.id,
        )
      ).length,
    ).toBe(0);

    const cloneEvent = (base: ReturnType<typeof mapper.toDomain>, status: Event['status'], id = base.id) =>
      new Event({
        id,
        title: base.title,
        description: base.description,
        category: base.category,
        facultyId: base.facultyId,
        organizerId: base.organizerId,
        organizerName: base.organizerName,
        buildingId: base.buildingId,
        specificLocation: base.specificLocation,
        startTime: base.startTime,
        endTime: base.endTime,
        originalEndTime: base.originalEndTime,
        status,
        accessType: base.accessType,
        price: base.price,
        isPublic: base.isPublic,
        requiresRegistration: base.requiresRegistration,
        maxCapacity: base.maxCapacity,
        availableCapacity: base.availableCapacity,
        imageUrl: base.imageUrl,
        tags: base.tags,
        modality: base.modality,
        paymentInstructions: base.paymentInstructions,
        isFeatured: base.isFeatured,
        stateVersion: base.stateVersion,
        pendingRescheduleNotice: base.pendingRescheduleNotice,
        rejectionReason: base.rejectionReason,
        cancellationReason: base.cancellationReason,
      });

    const domainPending = mapper.toDomain(pending);
    const missingTransition = await eventRepo.transitionStatus(
      cloneEvent(domainPending, 'PUBLICADO', randomUUID()),
      'PENDIENTE_APROBACION',
      { rejectSelfOrganizerId: 'other-approver' },
    );
    expect(missingTransition).toBe(false);
    await expect(
      eventRepo.transitionStatus(
        cloneEvent(domainPending, 'PUBLICADO'),
        'PENDIENTE_APROBACION',
        { rejectSelfOrganizerId: organizer.id },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      eventRepo.transitionStatus(
        cloneEvent(domainPending, 'PUBLICADO'),
        'PENDIENTE_APROBACION',
        { rejectSelfOrganizerId: 'other-approver', requireStartAfter: new Date() },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Events registration read repo
    expect(await eventsRegRepo.findByEventAndUser(published.id, r1.id)).toBeNull();
    expect(await eventsRegRepo.countActiveByEvent(published.id)).toBe(0);
    await appPrisma.eventRegistration.create({
      data: { eventId: published.id, userId: r1.id, status: 'CONFIRMADA' },
    });
    expect((await eventsRegRepo.findByEventAndUser(published.id, r1.id))?.status).toBe('CONFIRMADA');
    expect(await eventsRegRepo.countActiveByEvent(published.id)).toBe(1);

    // Event report repo: create + P2002 + threshold check + filters + resolve errors
    expect(await reportRepo.existsByEventAndReporter(published.id, r1.id)).toBe(false);
    const rep1 = await reportRepo.create({
      eventId: published.id,
      reporterUserId: r1.id,
      reason: 'INFORMACION_FALSA',
      description: 'First report',
      status: 'RECIBIDO',
    });
    expect(await reportRepo.existsByEventAndReporter(published.id, r1.id)).toBe(true);
    await expect(
      reportRepo.create({
        eventId: published.id,
        reporterUserId: r1.id,
        reason: 'OTRO',
        description: 'Duplicate report',
        status: 'RECIBIDO',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    await expect(
      reportRepo.createWithThresholdCheck({
        eventId: randomUUID(),
        reporterUserId: r2.id,
        reason: 'OTRO',
        description: 'Missing event',
        status: 'RECIBIDO',
      }),
    ).rejects.toBeInstanceOf(ResourceNotFoundException);

    await expect(
      reportRepo.createWithThresholdCheck({
        eventId: draft.id,
        reporterUserId: r2.id,
        reason: 'OTRO',
        description: 'Draft event',
        status: 'RECIBIDO',
      }),
    ).rejects.toBeInstanceOf(InvalidStateException);

    await expect(
      reportRepo.createWithThresholdCheck({
        eventId: published.id,
        reporterUserId: r1.id,
        reason: 'OTRO',
        description: 'Duplicate in tx',
        status: 'RECIBIDO',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    const out2 = await reportRepo.createWithThresholdCheck({
      eventId: published.id,
      reporterUserId: r2.id,
      reason: 'SPAM_O_DUPLICADO',
      description: 'Second report',
      status: 'RECIBIDO',
    });
    expect(out2.activeReportsCount).toBe(2);
    expect(out2.thresholdCrossed).toBe(false);

    const out3 = await reportRepo.createWithThresholdCheck({
      eventId: published.id,
      reporterUserId: r3.id,
      reason: 'CONTENIDO_INAPROPIADO',
      description: 'Third report crosses threshold',
      status: 'RECIBIDO',
    });
    expect(out3.activeReportsCount).toBe(3);
    expect(out3.thresholdCrossed).toBe(true);
    expect(await reportRepo.countReportsByEvent(published.id)).toBe(3);
    expect((await reportRepo.findReports({ status: 'RECIBIDO', eventId: published.id })).length).toBe(3);
    expect((await reportRepo.findById(rep1.id!))?.id).toBe(rep1.id);
    expect(await reportRepo.findById(randomUUID())).toBeNull();

    await expect(reportRepo.resolve(randomUUID(), 'RESUELTO', organizer.id, 'missing')).rejects.toBeInstanceOf(
      ResourceNotFoundException,
    );
    await reportRepo.resolve(rep1.id!, 'RESUELTO', organizer.id, 'Verified and resolved');
    await expect(reportRepo.resolve(rep1.id!, 'DESESTIMADO', organizer.id, 'already closed')).rejects.toBeInstanceOf(
      ConflictException,
    );

    // Event maintenance repository smoke against PgBouncer
    const dueCandidates = await unitOfWork.execute((tx) =>
      maintenanceRepo.claimDueReminderCandidatesTx(
        new Date(Date.now() + 30 * 60_000),
        new Date(Date.now() + 4 * 3_600_000),
        10,
        tx,
      ),
    );
    expect(Array.isArray(dueCandidates)).toBe(true);
  });

  it('registrations: covers PrismaRegistrationRepository reads, favorites, faculty guard, reactivation, and export audit', async () => {
    const regRepo = new PrismaRegistrationRepository(appPrisma);
    const { building, faculty, otherFaculty } = await getBuildingAndFaculty();
    const organizer = await seedTestUser({ facultyId: faculty.id });
    const member = await seedTestUser({ facultyId: faculty.id });
    const outsider = await seedTestUser({ facultyId: otherFaculty.id });
    const noProfileUser = await seedTestUser({ withProfile: false });
    const inactiveUser = await seedTestUser({ isActive: false });

    const event = await createPublishedEvent({
      organizerId: organizer.id,
      buildingId: building.id,
      facultyId: faculty.id,
      accessType: 'EXCLUSIVO_FACULTAD',
      maxCapacity: 1,
      availableCapacity: 1,
      startTime: new Date(Date.now() + 4 * 3_600_000),
    });

    expect((await regRepo.findEventForRegistration(event.id))?.id).toBe(event.id);
    expect(await regRepo.findEventForRegistration(randomUUID())).toBeNull();
    expect(await regRepo.findUserRegistration(event.id, member.id)).toBeNull();
    expect(await regRepo.findAttendeesByEvent(randomUUID())).toBeNull();

    await expect(
      regRepo.reserveSeat({ eventId: event.id, userId: inactiveUser.id, now: new Date() }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      regRepo.reserveSeat({ eventId: event.id, userId: outsider.id, now: new Date() }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    const now = new Date();
    const first = await regRepo.reserveSeat({ eventId: event.id, userId: member.id, now });
    expect(first.cycleCount).toBe(1);
    expect((await regRepo.findUserRegistration(event.id, member.id))?.status).toBe('CONFIRMADA');
    await expect(
      regRepo.reserveSeat({ eventId: event.id, userId: member.id, now }),
    ).rejects.toBeInstanceOf(ConflictException);

    // Sold out for second eligible user
    const secondEligible = await seedTestUser({ facultyId: faculty.id });
    await expect(
      regRepo.reserveSeat({ eventId: event.id, userId: secondEligible.id, now }),
    ).rejects.toBeInstanceOf(ConflictException);

    // Cancel and re-register increments cycleCount to 2
    const cancelOutcome = await regRepo.cancelRegistration({ eventId: event.id, userId: member.id, now });
    expect(cancelOutcome.releasedSeat).toBe(true);
    const reactivated = await regRepo.reserveSeat({ eventId: event.id, userId: member.id, now });
    expect(reactivated.cycleCount).toBe(2);

    // Itinerary with/without status filter + attendees fallback without profile
    await appPrisma.eventRegistration.create({
      data: { eventId: event.id, userId: noProfileUser.id, status: 'CONFIRMADA' },
    });
    expect((await regRepo.findUserItinerary(member.id)).length).toBe(1);
    expect((await regRepo.findUserItinerary(member.id, 'CONFIRMADA')).length).toBe(1);
    expect((await regRepo.findUserItinerary(member.id, 'CANCELADA')).length).toBe(0);

    const attendees = await regRepo.findAttendeesByEvent(event.id);
    expect(attendees?.attendees).toHaveLength(2);
    expect(attendees?.attendees.some((a) => a.fullName === 'Estudiante')).toBe(true);

    await regRepo.recordAttendeesExportAudit({
      eventId: event.id,
      actorId: organizer.id,
      totalAttendees: 2,
      ipAddress: '127.0.0.1',
    });
    expect(await appPrisma.auditLog.count({ where: { action: 'ATTENDEES_EXPORTED' } })).toBe(1);

    // Favorites idempotency
    await regRepo.addFavorite(event.id, member.id);
    await regRepo.addFavorite(event.id, member.id);
    expect((await regRepo.findUserFavorites(member.id)).length).toBe(1);
    await regRepo.removeFavorite(event.id, member.id);
    expect((await regRepo.findUserFavorites(member.id)).length).toBe(0);
  });

  it('notifications: covers PrismaNotificationRepository and PrismaBackgroundJobLockRepository guard and lifecycle paths', async () => {
    let clockNow = new Date('2026-12-20T12:00:00.000Z');
    const notifRepo = new PrismaNotificationRepository(appPrisma, {
      workerId: 'worker-pr53',
      leaseDurationMs: 10_000,
      clock: () => clockNow,
    });
    const lockRepo = new PrismaBackgroundJobLockRepository(appPrisma, {
      clock: () => clockNow,
    });
    const outboxWriter = new PrismaTransactionalOutboxWriter(appPrisma);

    const user = await seedTestUser();
    const other = await seedTestUser();
    const inactive = await seedTestUser({ isActive: false });

    // In-app notifications lifecycle
    await notifRepo.createInAppNotification({
      userId: user.id,
      title: 'Welcome',
      message: 'First notice',
      type: 'INFO',
      linkUrl: '/events',
    });
    await notifRepo.createInAppNotification({
      userId: user.id,
      title: 'Reminder',
      message: 'Second notice',
    });
    const list = await notifRepo.findUserNotifications(user.id);
    expect(list).toHaveLength(2);
    expect(await notifRepo.countUnread(user.id)).toBe(2);
    expect(await notifRepo.markAsRead(list[0].id, other.id)).toBe(false);
    expect(await notifRepo.markAsRead(list[0].id, user.id)).toBe(true);
    expect(await notifRepo.markAllAsRead(user.id)).toBe(1);
    expect(await notifRepo.countUnread(user.id)).toBe(0);

    // Outbox create, blank-guard checks, claim, fencing, anonymization cancellation, markFailed, markProcessed
    await notifRepo.createOutboxMessage({
      recipientId: user.id,
      eventType: 'PR53_OK',
      idempotencyKey: `pr53-ok-${randomUUID()}`,
      channel: 'EMAIL',
      destination: user.email,
      subject: 'Hello',
      content: 'World',
      payload: { sample: true },
      maxRetries: 3,
    });
    await notifRepo.createOutboxMessage({
      recipientId: inactive.id,
      eventType: 'PR53_INACTIVE',
      idempotencyKey: `pr53-inactive-${randomUUID()}`,
      channel: 'EMAIL',
      destination: inactive.email,
      subject: 'Blocked',
      content: 'Should cancel',
      maxRetries: 3,
    });
    expect(await notifRepo.markOutboxProcessed('any', '', 'worker-pr53')).toBe(false);
    expect(await notifRepo.markOutboxFailed('any', 'err', { claimToken: '', workerId: 'worker-pr53' })).toBe(false);

    const pendingRows = await appPrisma.notificationOutbox.findMany({ orderBy: { createdAt: 'asc' } });
    const okMsg = pendingRows.find((m) => m.eventType === 'PR53_OK')!;
    const inactiveMsg = pendingRows.find((m) => m.eventType === 'PR53_INACTIVE')!;

    expect(await notifRepo.claimOutboxMessageForDelivery(okMsg.id, undefined, '   ')).toBeNull();
    expect(await notifRepo.claimOutboxMessageForDelivery(inactiveMsg.id)).toBeNull();
    expect((await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: inactiveMsg.id } })).status).toBe(
      'FALLIDO',
    );

    const claimed = await notifRepo.claimOutboxMessageForDelivery(okMsg.id);
    expect(claimed?.claimToken).toBeTruthy();
    expect(await notifRepo.claimOutboxMessageForDelivery(okMsg.id, 'wrong-token')).toBeNull();
    const refreshed = await notifRepo.claimOutboxMessageForDelivery(okMsg.id, claimed!.claimToken!);
    expect(refreshed?.claimToken).toBe(claimed!.claimToken);

    expect(
      await notifRepo.markOutboxFailed(okMsg.id, 'Transient 503', {
        claimToken: claimed!.claimToken!,
        workerId: 'worker-pr53',
        delayMs: 60_000,
      }),
    ).toBe(true);
    expect((await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: okMsg.id } })).status).toBe(
      'PENDIENTE',
    );

    clockNow = new Date(clockNow.getTime() + 65_000);
    const reclaimed = await notifRepo.claimOutboxMessageForDelivery(okMsg.id);
    expect(reclaimed?.claimToken).toBeTruthy();
    expect(
      await notifRepo.markOutboxFailed(okMsg.id, 'Permanent 422', {
        claimToken: reclaimed!.claimToken!,
        workerId: 'worker-pr53',
        forcePermanent: true,
      }),
    ).toBe(true);
    expect((await appPrisma.notificationOutbox.findUniqueOrThrow({ where: { id: okMsg.id } })).status).toBe(
      'FALLIDO',
    );

    // Transactional outbox writer smoke
    await unitOfWork.execute((tx) =>
      outboxWriter.enqueueBatch(tx, [
        {
          recipientId: user.id,
          eventType: 'GENERIC_NOTIFICATION',
          idempotencyKey: `pr53-tx-${randomUUID()}`,
          title: 'Tx Title',
          message: 'Tx Message',
          email: user.email,
        },
      ]),
    );
    expect(await appPrisma.notificationOutbox.count({ where: { eventType: 'GENERIC_NOTIFICATION' } })).toBe(1);

    // Background job locks: blank guards, acquire, busy, renew, release, expiry
    expect(
      await lockRepo.acquireLock({ jobName: '   ', workerId: 'w1', leaseDurationMs: 5_000 }),
    ).toBeNull();
    expect(
      await lockRepo.renewLock({ jobName: 'JOB', workerId: 'w1', lockToken: ' ', leaseDurationMs: 5_000 }),
    ).toBe(false);
    expect(
      await lockRepo.releaseLock({ jobName: 'JOB', workerId: 'w1', lockToken: '', markCompleted: false }),
    ).toBe(false);

    const lock = await lockRepo.acquireLock({ jobName: 'PR53_JOB', workerId: 'w1', leaseDurationMs: 5_000 });
    expect(lock).not.toBeNull();
    expect(await lockRepo.acquireLock({ jobName: 'PR53_JOB', workerId: 'w2', leaseDurationMs: 5_000 })).toBeNull();
    expect(
      await lockRepo.renewLock({ jobName: 'PR53_JOB', workerId: 'w1', lockToken: 'wrong', leaseDurationMs: 5_000 }),
    ).toBe(false);
    expect(
      await lockRepo.renewLock({
        jobName: 'PR53_JOB',
        workerId: 'w1',
        lockToken: lock!.lockToken,
        leaseDurationMs: 10_000,
      }),
    ).toBe(true);
    expect(
      await lockRepo.releaseLock({
        jobName: 'PR53_JOB',
        workerId: 'w1',
        lockToken: lock!.lockToken,
        markCompleted: true,
      }),
    ).toBe(true);
  });

  it('radar: covers filters, unaccent search, featured events, map pins, and user context branches', async () => {
    const radarRepo = new PrismaRadarRepository(appPrisma);
    const { building, faculty } = await getBuildingAndFaculty();
    const blqJ = await appPrisma.building.findUniqueOrThrow({ where: { code: 'BLQ-J' } });
    const organizer = await seedTestUser({ facultyId: faculty.id });
    const userWithProfile = await seedTestUser({ facultyId: faculty.id, withProfile: true });
    const userWithoutProfile = await seedTestUser({ withProfile: false });

    const now = Date.now();
    // Create live featured free event (matches activeOnly, isFree: true, featuredOnly, unaccent search)
    const liveEvent = await appPrisma.event.create({
      data: {
        title: 'Conferencia de Música Andina',
        description: 'Sesión acústica gratuita en auditorio principal',
        category: 'CULTURAL',
        facultyId: faculty.id,
        organizerId: organizer.id,
        organizerName: 'Escuela Cultural',
        buildingId: building.id,
        specificLocation: 'Auditorio Central',
        startTime: new Date(now - 30 * 60_000),
        endTime: new Date(now + 60 * 60_000),
        originalEndTime: new Date(now + 60 * 60_000),
        status: 'PUBLICADO',
        accessType: 'LIBRE',
        price: 0,
        isPublic: true,
        requiresRegistration: false,
        modality: 'PRESENCIAL',
        isFeatured: true,
        tags: ['musica', 'cultura'],
      },
    });
    // Create upcoming paid featured event (matches isFree: false, date window)
    const upcomingPaid = await appPrisma.event.create({
      data: {
        title: 'Taller Avanzado de Robótica',
        description: 'Práctica de control con kits',
        category: 'ACADEMICO',
        facultyId: faculty.id,
        organizerId: organizer.id,
        organizerName: 'Laboratorio ECI',
        buildingId: building.id,
        specificLocation: 'Lab 204',
        startTime: new Date(now + 3 * 3_600_000),
        endTime: new Date(now + 5 * 3_600_000),
        originalEndTime: new Date(now + 5 * 3_600_000),
        status: 'PUBLICADO',
        accessType: 'REGISTRO_PREVIO',
        price: 25000,
        isPublic: true,
        requiresRegistration: true,
        maxCapacity: 20,
        availableCapacity: 20,
        modality: 'HIBRIDO',
        isFeatured: true,
        tags: ['robotica'],
      },
    });
    // Create recently finished event (same Bogota day) to exercise FINALIZADO map pin status
    const dayStart = new Date(now - 2 * 3_600_000);
    const dayEnd = new Date(now - 1 * 3_600_000);
    await appPrisma.event.create({
      data: {
        title: 'Charla Finalizada Hoy',
        description: 'Evento terminado antes de la consulta',
        category: 'CULTURAL',
        facultyId: faculty.id,
        organizerId: organizer.id,
        organizerName: 'Escuela Cultural',
        buildingId: blqJ.id,
        specificLocation: 'Sala 1',
        startTime: dayStart,
        endTime: dayEnd,
        originalEndTime: dayEnd,
        status: 'PUBLICADO',
        accessType: 'LIBRE',
        price: 0,
        isPublic: true,
        requiresRegistration: false,
        modality: 'PRESENCIAL',
        tags: ['historia'],
      },
    });

    // Non-search path with every optional filter
    const activeFree = await radarRepo.findRadarEvents({
      page: 1,
      limit: 10,
      category: 'CULTURAL',
      facultyId: faculty.id,
      buildingId: building.code,
      modality: 'PRESENCIAL',
      accessType: 'LIBRE',
      featuredOnly: true,
      isFree: true,
      activeOnly: true,
    });
    expect(activeFree.events.map((e) => e.id)).toContain(liveEvent.id);
    expect(activeFree.activeCount).toBeGreaterThanOrEqual(1);

    const paidWindow = await radarRepo.findRadarEvents({
      page: 1,
      limit: 10,
      category: 'ACADEMICO',
      facultyId: faculty.id,
      buildingId: building.id,
      modality: 'HIBRIDO',
      accessType: 'REGISTRO_PREVIO',
      featuredOnly: true,
      isFree: false,
      startDate: new Date(now + 2 * 3_600_000).toISOString(),
      endDate: new Date(now + 6 * 3_600_000).toISOString(),
    });
    expect(paidWindow.events.map((e) => e.id)).toEqual([upcomingPaid.id]);
    expect(paidWindow.upcomingCount).toBeGreaterThanOrEqual(1);

    // Normalized unaccent search with all filters (free active + paid range + non-matching)
    const searchFree = await radarRepo.findRadarEvents({
      page: 1,
      limit: 10,
      search: 'musica',
      category: 'CULTURAL',
      facultyId: faculty.id,
      buildingId: building.code,
      modality: 'PRESENCIAL',
      accessType: 'LIBRE',
      featuredOnly: true,
      isFree: true,
      activeOnly: true,
    });
    expect(searchFree.events.map((e) => e.id)).toContain(liveEvent.id);
    expect(searchFree.total).toBe(1);

    const searchPaid = await radarRepo.findRadarEvents({
      page: 1,
      limit: 10,
      search: 'robotica',
      category: 'ACADEMICO',
      facultyId: faculty.id,
      buildingId: building.id,
      modality: 'HIBRIDO',
      accessType: 'REGISTRO_PREVIO',
      featuredOnly: true,
      isFree: false,
      startDate: new Date(now + 2 * 3_600_000).toISOString(),
      endDate: new Date(now + 6 * 3_600_000).toISOString(),
    });
    expect(searchPaid.events.map((e) => e.id)).toEqual([upcomingPaid.id]);

    const searchMiss = await radarRepo.findRadarEvents({
      page: 1,
      limit: 10,
      search: 'termino_inexistente_pr53',
    });
    expect(searchMiss.total).toBe(0);
    expect(searchMiss.events).toEqual([]);

    // Featured events return both EN_CURSO and PROXIMO
    const featured = await radarRepo.findFeaturedEvents(6);
    expect(featured.some((e) => e.temporalStatus === 'EN_CURSO' && e.isLive)).toBe(true);
    expect(featured.some((e) => e.temporalStatus === 'PROXIMO' && !e.isLive)).toBe(true);

    // Map pins: anonymous (no events, preserves null coords for BLQ-J) and authenticated with category/date
    const anonPins = await radarRepo.findMapPins({}, false);
    const anonBlqJ = anonPins.find((p) => p.buildingId === blqJ.id);
    expect(anonBlqJ?.latitude).toBeNull();
    expect(anonBlqJ?.longitude).toBeNull();
    expect(anonBlqJ?.events).toEqual([]);

    const authPins = await radarRepo.findMapPins(
      { date: new Date(now).toISOString(), category: 'CULTURAL' },
      true,
    );
    expect(authPins.some((p) => p.hasLiveEvents)).toBe(true);
    // LEFT JOIN contract: active buildings without matching events are preserved with totalEvents=0.
    expect(authPins.some((p) => p.buildingId === building.id)).toBe(true);
    expect(authPins.some((p) => p.totalEvents === 0 && p.events.length === 0)).toBe(true);

    expect(await radarRepo.findBuildingMapPin('DOES-NOT-EXIST', true)).toBeNull();
    const singleAnon = await radarRepo.findBuildingMapPin(blqJ.code, false);
    expect(singleAnon?.events).toEqual([]);
    const singleAuth = await radarRepo.findBuildingMapPin(building.code, true);
    expect(singleAuth?.events.some((e) => e.temporalStatus === 'EN_CURSO')).toBe(true);
    expect(singleAuth?.events.some((e) => e.temporalStatus === 'PROXIMO')).toBe(true);

    // Check FINALIZADO status only when ended earlier in the same Bogota day
    const blqJPin = await radarRepo.findBuildingMapPin(blqJ.code, true);
    if (blqJPin && blqJPin.events.length > 0) {
      expect(blqJPin.events.some((e) => e.temporalStatus === 'FINALIZADO')).toBe(true);
    }

    // Tie-breaker user context (with and without profile)
    const ctx = await radarRepo.getUserContext(userWithProfile.id);
    expect(ctx?.userId).toBe(userWithProfile.id);
    expect(ctx?.facultyId).toBe(faculty.id);
    expect(await radarRepo.getUserContext(userWithoutProfile.id)).toBeNull();
  });

  it('users: covers PrismaUserProfileRepository pagination, profile/avatar upsert, media cleanup, governance guards, and audit', async () => {
    const userProfileRepo = new PrismaUserProfileRepository(appPrisma);
    const { building, faculty } = await getBuildingAndFaculty();

    const adminA = await seedTestUser({ role: 'ADMIN', affiliation: 'PERSONAL', facultyId: faculty.id, fullName: 'Admin One' });
    await appPrisma.userCapability.create({ data: { userId: adminA.id, capability: 'ADMINISTRADOR' } });
    const adminB = await seedTestUser({ role: 'ADMIN', affiliation: 'PERSONAL', facultyId: faculty.id, fullName: 'Admin Two' });
    await appPrisma.userCapability.create({ data: { userId: adminB.id, capability: 'ADMINISTRADOR' } });

    const student = await seedTestUser({ role: 'ESTUDIANTE', facultyId: faculty.id, fullName: 'Lucía Ramírez' });
    const noProfile = await seedTestUser({ withProfile: false });
    const inactive = await seedTestUser({ isActive: false });
    const substitute = await seedTestUser({ role: 'DOCENTE', affiliation: 'PERSONAL', fullName: 'Substitute Org' });
    await appPrisma.userCapability.create({ data: { userId: substitute.id, capability: 'PUBLICADOR' } });

    // findById found & missing
    expect((await userProfileRepo.findById(student.id))?.id).toBe(student.id);
    expect(await userProfileRepo.findById(randomUUID())).toBeNull();

    // findPaginated with all filters and empty page
    const filtered = await userProfileRepo.findPaginated({
      role: 'ESTUDIANTE',
      isActive: true,
      facultyId: faculty.id,
      q: 'ramírez',
      page: 1,
      limit: 10,
    });
    expect(filtered.items.map((u) => u.id)).toEqual([student.id]);
    const byPerm = await userProfileRepo.findPaginated({
      permission: 'ADMINISTRADOR',
      isActive: true,
      page: 1,
      limit: 10,
    });
    expect(byPerm.total).toBe(2);
    const emptyUsers = await userProfileRepo.findPaginated({ q: 'zzz-nobody-pr53', page: 1, limit: 10 });
    expect(emptyUsers.total).toBe(0);
    expect(emptyUsers.totalPages).toBe(1);

    // updateProfile: upsert create on user without profile + partial update in TransactionContext
    const createdProfileUser = await userProfileRepo.updateProfile(noProfile.id, {});
    expect(createdProfileUser.profile?.fullName).toBe('Usuario');
    const updatedProfile = await unitOfWork.execute((tx) =>
      userProfileRepo.updateProfile(
        noProfile.id,
        {
          fullName: 'Updated Name',
          academicProgram: 'Matemáticas',
          semester: 5,
          interests: ['ciencias'],
          avatarUrl: 'https://example.com/a.webp',
          useMicrosoftPhoto: false,
          emailReminders: false,
        },
        tx,
      ),
    );
    expect(updatedProfile.profile?.academicProgram).toBe('Matemáticas');
    expect(updatedProfile.profile?.emailReminders).toBe(false);

    // updateProfileAvatar: 404, 403 inactive, upsert create, update returning previousAvatarUrl
    await expect(
      userProfileRepo.updateProfileAvatar(randomUUID(), { avatarUrl: 'avatars/missing.webp' }),
    ).rejects.toBeInstanceOf(ResourceNotFoundException);
    await expect(
      userProfileRepo.updateProfileAvatar(inactive.id, { avatarUrl: 'avatars/inactive.webp' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const freshNoProfile = await seedTestUser({ withProfile: false });
    const firstAvatar = await userProfileRepo.updateProfileAvatar(freshNoProfile.id, {
      avatarUrl: 'avatars/first.webp',
    });
    expect(firstAvatar.previousAvatarUrl).toBeNull();
    const secondAvatar = await userProfileRepo.updateProfileAvatar(freshNoProfile.id, {
      avatarUrl: 'avatars/second.webp',
      useMicrosoftPhoto: false,
    });
    expect(secondAvatar.previousAvatarUrl).toBe('avatars/first.webp');

    // findPendingMediaBlobCleanups: ignores invalid/completed and returns pending with default sourceOperation
    const pendingKey = `${randomUUID()}.webp`;
    const completedKey = `${randomUUID()}.webp`;
    const pendingTarget = `avatars/${pendingKey}`;
    const completedTarget = `avatars/${completedKey}`;
    const oldTime = new Date(Date.now() - 60_000);
    await appPrisma.auditLog.createMany({
      data: [
        {
          actorId: adminA.id,
          action: 'MEDIA_BLOB_CLEANUP_PENDING',
          targetEntity: 'MediaBlob',
          targetId: pendingTarget,
          payload: { container: 'avatars', objectKey: pendingKey },
          ipAddress: '127.0.0.1',
          createdAt: oldTime,
        },
        {
          actorId: adminA.id,
          action: 'MEDIA_BLOB_CLEANUP_PENDING',
          targetEntity: 'MediaBlob',
          targetId: completedTarget,
          payload: { container: 'avatars', objectKey: completedKey, sourceOperation: 'replace' },
          ipAddress: '127.0.0.1',
          createdAt: oldTime,
        },
        {
          actorId: adminA.id,
          action: 'MEDIA_BLOB_CLEANUP_COMPLETED',
          targetEntity: 'MediaBlob',
          targetId: completedTarget,
          payload: { container: 'avatars', objectKey: completedKey },
          ipAddress: '127.0.0.1',
          createdAt: new Date(),
        },
        {
          actorId: adminA.id,
          action: 'MEDIA_BLOB_CLEANUP_PENDING',
          targetEntity: 'MediaBlob',
          targetId: 'invalid/bad-entry',
          payload: { container: 'unknown', objectKey: '../escape' },
          ipAddress: '127.0.0.1',
          createdAt: oldTime,
        },
      ],
    });
    const pendingCleanups = await userProfileRepo.findPendingMediaBlobCleanups(10);
    expect(pendingCleanups.map((c) => c.targetId)).toEqual([pendingTarget]);
    expect(pendingCleanups[0].sourceOperation).toBe('unknown');

    // updatePermissions: 404, 409 inactive, 409 self-revoke admin, revoke sessions when removing privileged cap
    await expect(
      userProfileRepo.updatePermissions({
        userId: randomUUID(),
        permissions: ['PUBLICADOR'],
        actorId: adminA.id,
        ipAddress: '127.0.0.1',
      }),
    ).rejects.toBeInstanceOf(ResourceNotFoundException);
    await expect(
      userProfileRepo.updatePermissions({
        userId: inactive.id,
        permissions: ['PUBLICADOR'],
        actorId: adminA.id,
        ipAddress: '127.0.0.1',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      userProfileRepo.updatePermissions({
        userId: adminA.id,
        permissions: [],
        actorId: adminA.id,
        ipAddress: '127.0.0.1',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    await appPrisma.refreshToken.create({
      data: {
        userId: adminB.id,
        tokenHash: `rt-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 3_600_000),
        sessionStartedAt: new Date(),
        absoluteExpiresAt: new Date(Date.now() + 7_200_000),
      },
    });
    const revokedRes = await userProfileRepo.updatePermissions({
      userId: adminB.id,
      permissions: ['PUBLICADOR'],
      actorId: adminA.id,
      ipAddress: '127.0.0.1',
    });
    expect(revokedRes.sessionsRevoked).toBe(true);

    // updateRole: 404 & valid transition
    await expect(userProfileRepo.updateRole(randomUUID(), 'DOCENTE', adminA.id)).rejects.toBeInstanceOf(
      ResourceNotFoundException,
    );
    await userProfileRepo.updateRole(student.id, 'ESTUDIANTE', adminA.id);

    // updateOrganizerStatus: 404, enable/disable PUBLICADOR
    await expect(userProfileRepo.updateOrganizerStatus(randomUUID(), true, adminA.id)).rejects.toBeInstanceOf(
      ResourceNotFoundException,
    );
    const enabledOrg = await userProfileRepo.updateOrganizerStatus(student.id, true, adminA.id);
    expect(enabledOrg.capabilities).toContain('PUBLICADOR');
    const disabledOrg = await userProfileRepo.updateOrganizerStatus(student.id, false, adminA.id);
    expect(disabledOrg.capabilities).not.toContain('PUBLICADOR');

    // updatePassword
    await userProfileRepo.updatePassword(student.id, 'argon2-updated-hash');
    expect(
      (await appPrisma.user.findUniqueOrThrow({ where: { id: student.id } })).passwordHash,
    ).toBe('argon2-updated-hash');

    // updateStatus: 404, self-deactivate 409, last admin 409, deactivate with skipAudit, reactivate
    await expect(
      userProfileRepo.updateStatus({
        userId: randomUUID(),
        isActive: false,
        actorId: adminA.id,
        ipAddress: '127.0.0.1',
      }),
    ).rejects.toBeInstanceOf(ResourceNotFoundException);
    await expect(
      userProfileRepo.updateStatus({
        userId: adminA.id,
        isActive: false,
        actorId: adminA.id,
        ipAddress: '127.0.0.1',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    const deactivated = await userProfileRepo.updateStatus({
      userId: student.id,
      isActive: false,
      actorId: adminA.id,
      ipAddress: '127.0.0.1',
      skipAudit: true,
    });
    expect(deactivated.user.isActive).toBe(false);
    const reactivated = await userProfileRepo.updateStatus({
      userId: student.id,
      isActive: true,
      actorId: adminA.id,
      ipAddress: '127.0.0.1',
    });
    expect(reactivated.user.isActive).toBe(true);

    // anonymizeUserByAdmin: 404, self 409, future event without substitute 409, transfer + anonymize + already-anonymized 409
    await expect(
      userProfileRepo.anonymizeUserByAdmin({
        targetUserId: randomUUID(),
        actorId: adminA.id,
        requestReference: 'ARCO-404',
        reason: 'Missing target',
        ipAddress: '127.0.0.1',
      }),
    ).rejects.toBeInstanceOf(ResourceNotFoundException);
    await expect(
      userProfileRepo.anonymizeUserByAdmin({
        targetUserId: adminA.id,
        actorId: adminA.id,
        requestReference: 'ARCO-SELF',
        reason: 'Self attempt',
        ipAddress: '127.0.0.1',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    const hosted = await createPublishedEvent({
      organizerId: student.id,
      buildingId: building.id,
      facultyId: faculty.id,
    });
    await expect(
      userProfileRepo.anonymizeUserByAdmin({
        targetUserId: student.id,
        actorId: adminA.id,
        requestReference: 'ARCO-BLOCKED',
        reason: 'Future active event exists',
        ipAddress: '127.0.0.1',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    const anonymized = await userProfileRepo.anonymizeUserByAdmin({
      targetUserId: student.id,
      actorId: adminA.id,
      requestReference: 'ARCO-OK-1',
      reason: 'Data subject request',
      transferOrganizerToId: substitute.id,
      ipAddress: '127.0.0.1',
    });
    expect(anonymized.handledEventsCount).toBe(1);
    expect((await appPrisma.event.findUniqueOrThrow({ where: { id: hosted.id } })).organizerId).toBe(
      substitute.id,
    );
    await expect(
      userProfileRepo.updateRole(student.id, 'ESTUDIANTE', adminA.id),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      userProfileRepo.updateStatus({
        userId: student.id,
        isActive: true,
        actorId: adminA.id,
        ipAddress: '127.0.0.1',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      userProfileRepo.updateOrganizerStatus(student.id, true, adminA.id),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      userProfileRepo.anonymizeUserByAdmin({
        targetUserId: student.id,
        actorId: adminA.id,
        requestReference: 'ARCO-REPEAT',
        reason: 'Already anonymized',
        ipAddress: '127.0.0.1',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    // logAudit with null actorId and omitted payload + PR-6.1 correlation columns
    const correlatedRequestId = 'pr61-pgbouncer-req-01';
    const correlatedTraceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    await runWithCorrelationContext(
      { requestId: correlatedRequestId, traceparent: correlatedTraceparent },
      async () => {
        await userProfileRepo.logAudit({
          actorId: null,
          action: 'PR53_USERS_AUDIT',
          targetEntity: 'User',
          targetId: student.id,
          ipAddress: '127.0.0.1',
        });
      },
    );
    const persistedAudit = await appPrisma.auditLog.findFirstOrThrow({
      where: { action: 'PR53_USERS_AUDIT' },
    });
    expect(persistedAudit.requestId).toBe(correlatedRequestId);
    expect(persistedAudit.traceparent).toBe(correlatedTraceparent);
  });

  it('PR-6.2: verifies SQL GROUP BY analytics (from/to America/Bogota, 0 PII), zero Radar N+1, and EXPLAIN (ANALYZE, BUFFERS) plans', async () => {
    const analyticsRepo = new PrismaAnalyticsRepository(appPrisma);
    const radarRepo = new PrismaRadarRepository(appPrisma);
    const { building, faculty, otherFaculty } = await getBuildingAndFaculty();
    const blqJ = await appPrisma.building.findUniqueOrThrow({ where: { code: 'BLQ-J' } });
    const organizer = await seedTestUser({ facultyId: faculty.id, fullName: 'Org Analytics PII' });
    const att1 = await seedTestUser({ facultyId: faculty.id, fullName: 'Attendee One PII' });
    const att2 = await seedTestUser({ facultyId: otherFaculty.id, fullName: 'Attendee Two PII' });

    // Inside America/Bogota 2026-06-15 (2026-06-15 22:00 COT == 2026-06-16 03:00 UTC)
    const lateEveningBogota = new Date('2026-06-16T03:00:00.000Z');
    const lateEveningEnd = new Date('2026-06-16T04:00:00.000Z');
    // Outside range (next day in Bogota: 2026-06-16 00:00 COT == 2026-06-16 05:00 UTC)
    const nextDayBogota = new Date('2026-06-16T05:00:00.000Z');
    const nextDayEnd = new Date('2026-06-16T06:00:00.000Z');

    const evtInRangeA = await appPrisma.event.create({
      data: {
        title: 'Seminario Nocturno Bogotá',
        description: 'Prueba de límite de día UTC-5',
        category: 'ACADEMICO',
        facultyId: faculty.id,
        organizerId: organizer.id,
        organizerName: 'Facultad Sistemas',
        buildingId: building.id,
        specificLocation: 'Salón 101',
        startTime: lateEveningBogota,
        endTime: lateEveningEnd,
        originalEndTime: lateEveningEnd,
        status: 'PUBLICADO',
        accessType: 'REGISTRO_PREVIO',
        price: 0,
        isPublic: true,
        requiresRegistration: true,
        maxCapacity: 50,
        availableCapacity: 10, // 80% occupancy
        modality: 'PRESENCIAL',
        isFeatured: true,
        tags: ['pr62'],
      },
    });
    const evtInRangeB = await appPrisma.event.create({
      data: {
        title: 'Concierto Día Bogotá',
        description: 'Segundo evento en ventana',
        category: 'CULTURAL',
        facultyId: otherFaculty.id,
        organizerId: organizer.id,
        organizerName: 'Bienestar',
        buildingId: blqJ.id,
        specificLocation: 'Patio J',
        startTime: new Date('2026-06-15T15:00:00.000Z'),
        endTime: new Date('2026-06-15T17:00:00.000Z'),
        originalEndTime: new Date('2026-06-15T17:00:00.000Z'),
        status: 'PUBLICADO',
        accessType: 'LIBRE',
        price: 0,
        isPublic: true,
        requiresRegistration: false,
        maxCapacity: 100,
        availableCapacity: 50, // 50% occupancy
        modality: 'PRESENCIAL',
        tags: ['pr62'],
      },
    });
    // Event outside Bogota date window (must be excluded by from/to)
    await appPrisma.event.create({
      data: {
        title: 'Evento Fuera de Ventana',
        description: 'Debe excluirse del día 2026-06-15 Bogotá',
        category: 'DEPORTIVO',
        facultyId: faculty.id,
        organizerId: organizer.id,
        organizerName: 'Deportes',
        buildingId: building.id,
        specificLocation: 'Cancha',
        startTime: nextDayBogota,
        endTime: nextDayEnd,
        originalEndTime: nextDayEnd,
        status: 'PUBLICADO',
        accessType: 'LIBRE',
        price: 0,
        isPublic: true,
        requiresRegistration: false,
        maxCapacity: 20,
        availableCapacity: 0,
        modality: 'PRESENCIAL',
        tags: ['pr62'],
      },
    });

    await appPrisma.eventRegistration.createMany({
      data: [
        { eventId: evtInRangeA.id, userId: att1.id, status: 'ASISTIO' },
        { eventId: evtInRangeA.id, userId: att2.id, status: 'CONFIRMADA' },
        { eventId: evtInRangeB.id, userId: att1.id, status: 'ASISTIO' },
      ],
    });

    const filteredAgg = await analyticsRepo.getDashboardAggregates({
      from: new Date('2026-06-15T00:00:00.000-05:00'),
      to: new Date('2026-06-15T23:59:59.999-05:00'),
    });
    // Exact check: 2 events in range (not 3), fan-out safe average occupancy (80 + 50)/2 = 65.0
    expect(filteredAgg.totalPublishedEvents).toBe(2);
    expect(filteredAgg.totalRegistrations).toBe(3);
    expect(filteredAgg.totalAttendeesCheckedIn).toBe(2);
    expect(filteredAgg.averageCapacityOccupancy).toBe(65);
    expect(filteredAgg.eventsByCategory).toEqual([
      { category: 'ACADEMICO', count: 1 },
      { category: 'CULTURAL', count: 1 },
    ]);
    const facStat = filteredAgg.attendanceByFaculty.find((f) => f.facultyId === faculty.id);
    const otherFacStat = filteredAgg.attendanceByFaculty.find((f) => f.facultyId === otherFaculty.id);
    expect(facStat).toMatchObject({ totalRegistrations: 2, totalCheckedIn: 1 });
    expect(otherFacStat).toMatchObject({ totalRegistrations: 1, totalCheckedIn: 1 });
    const serialized = JSON.stringify(filteredAgg);
    expect(serialized).not.toContain('Attendee One PII');
    expect(serialized).not.toContain(att1.email);

    // Verify Radar single-query map pins preserve real + null coordinates and active buildings with 0 events
    const pinsForDay = await radarRepo.findMapPins({ date: '2026-06-15T00:00:00.000-05:00' }, true);
    const pinsWithEvents = pinsForDay.filter((p) => p.totalEvents > 0);
    expect(pinsWithEvents).toHaveLength(2);
    const blqJPin = pinsForDay.find((p) => p.buildingId === blqJ.id);
    expect(blqJPin?.latitude).toBeNull();
    expect(blqJPin?.longitude).toBeNull();
    expect(blqJPin?.totalEvents).toBe(1);
    const distinctEventIds = new Set(pinsWithEvents.flatMap((p) => p.events.map((e) => e.id)));
    expect(distinctEventIds.size).toBe(2);

    // Prove PostgreSQL FK enforces events.building_id = buildings.id (rejecting non-id building codes)
    expect(building.code).not.toBe(building.id);
    await expect(
      appPrisma.event.create({
        data: {
          title: 'Invalid Code Reference',
          description: 'Must be rejected by events_building_id_fkey',
          category: 'ACADEMICO',
          facultyId: faculty.id,
          organizerId: organizer.id,
          organizerName: 'Facultad Sistemas',
          buildingId: building.code,
          specificLocation: 'Salón 999',
          startTime: lateEveningBogota,
          endTime: lateEveningEnd,
          originalEndTime: lateEveningEnd,
          status: 'PUBLICADO',
          accessType: 'LIBRE',
          price: 0,
          isPublic: true,
          requiresRegistration: false,
          modality: 'PRESENCIAL',
          tags: ['pr62'],
        },
      }),
    ).rejects.toThrow(/events_building_id_fkey|Foreign key constraint/i);

    // Prove findBuildingMapPin resolves identically by building.id and building.code without duplicates (D-09 preserved)
    const liveBuildingEvent = await createPublishedEvent({
      organizerId: organizer.id,
      buildingId: building.id,
      facultyId: faculty.id,
      startTime: new Date(Date.now() + 30 * 60_000),
      endTime: new Date(Date.now() + 90 * 60_000),
    });
    const pinById = await radarRepo.findBuildingMapPin(building.id, true);
    const pinByCode = await radarRepo.findBuildingMapPin(building.code, true);
    expect(pinById).toEqual(pinByCode);
    expect(pinById?.buildingId).toBe(building.id);
    expect(pinById?.events.map((e) => e.id)).toEqual([liveBuildingEvent.id]);
    const anonPinByCode = await radarRepo.findBuildingMapPin(blqJ.code, false);
    const anonPinById = await radarRepo.findBuildingMapPin(blqJ.id, false);
    expect(anonPinByCode).toEqual(anonPinById);
    expect(anonPinByCode?.events).toEqual([]);
    expect(anonPinByCode?.latitude).toBeNull();
    expect(anonPinByCode?.longitude).toBeNull();

    // Verify real PostgreSQL 16 composite indexes exist and capture EXPLAIN (ANALYZE, BUFFERS)
    const indexRows = await adminPrisma.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'events_schema'
        AND indexname IN (
          'events_status_is_public_start_time_created_at_idx',
          'events_status_is_public_is_featured_end_time_start_time_idx',
          'events_status_category_start_time_idx',
          'event_registrations_event_id_status_idx'
        )
      ORDER BY indexname ASC
    `;
    expect(indexRows.map((r) => r.indexname)).toEqual([
      'event_registrations_event_id_status_idx',
      'events_status_category_start_time_idx',
      'events_status_is_public_is_featured_end_time_start_time_idx',
      'events_status_is_public_start_time_created_at_idx',
    ]);

    const explainQueries: Array<{ name: string; sql: string }> = [
      {
        name: 'analytics_events_group_by_category',
        sql: `
          EXPLAIN (ANALYZE, BUFFERS)
          SELECT e."category"::text AS "category", COUNT(*)::int AS "count"
          FROM "events_schema"."events" e
          WHERE e."status" = 'PUBLICADO'::"events_schema"."EventStatus"
            AND e."start_time" >= '2026-06-15 05:00:00.000'::timestamp
            AND e."start_time" <= '2026-06-16 04:59:59.999'::timestamp
          GROUP BY e."category"
          ORDER BY e."category" ASC
        `,
      },
      {
        name: 'analytics_registrations_join',
        sql: `
          EXPLAIN (ANALYZE, BUFFERS)
          SELECT
            COUNT(r."id")::int AS "totalRegistrations",
            COUNT(r."id") FILTER (WHERE r."status" = 'ASISTIO'::"events_schema"."RegistrationStatus")::int AS "totalAttendeesCheckedIn"
          FROM "events_schema"."events" e
          INNER JOIN "events_schema"."event_registrations" r ON r."event_id" = e."id"
          WHERE e."status" = 'PUBLICADO'::"events_schema"."EventStatus"
            AND e."start_time" >= '2026-06-15 05:00:00.000'::timestamp
            AND e."start_time" <= '2026-06-16 04:59:59.999'::timestamp
        `,
      },
      {
        name: 'radar_map_pins_join',
        sql: `
          EXPLAIN (ANALYZE, BUFFERS)
          SELECT b."id", b."name", b."latitude", b."longitude",
                 e."id" AS "eventId", e."title", e."category"::text, e."specific_location", e."start_time", e."end_time"
          FROM "campus_schema"."buildings" b
          INNER JOIN "events_schema"."events" e ON e."building_id" = b."id"
          WHERE b."is_active" = true
            AND e."status" = 'PUBLICADO'::"events_schema"."EventStatus"
            AND e."is_public" = true
            AND e."start_time" <= '2026-06-16 04:59:59.999'::timestamp
            AND e."end_time" >= '2026-06-15 05:00:00.000'::timestamp
          ORDER BY b."id" ASC, e."start_time" ASC
        `,
      },
      {
        name: 'radar_featured_events',
        sql: `
          EXPLAIN (ANALYZE, BUFFERS)
          SELECT e."id", e."title", b."name"
          FROM "events_schema"."events" e
          INNER JOIN "campus_schema"."buildings" b ON b."id" = e."building_id"
          WHERE e."status" = 'PUBLICADO'::"events_schema"."EventStatus"
            AND e."is_public" = true
            AND e."is_featured" = true
            AND e."end_time" >= '2026-06-15 05:00:00.000'::timestamp
          ORDER BY e."start_time" ASC
          LIMIT 6
        `,
      },
    ];

    for (const q of explainQueries) {
      const planRows = await adminPrisma.$queryRawUnsafe<Array<{ 'QUERY PLAN': string }>>(q.sql);
      const planText = planRows.map((r) => r['QUERY PLAN']).join('\n');
      expect(planText).toContain('Execution Time:');
      console.info(`[PR-6.2 EXPLAIN ${q.name}]\n${planText}`);
    }
  });

  it('smoke verifies remaining 4 contexts directly via PgBouncer: analytics, checkin, moderation, qa', async () => {
    const analyticsRepo = new PrismaAnalyticsRepository(appPrisma);
    const checkinRepo = new PrismaCheckinRepository(appPrisma);
    const moderationRepo = new PrismaModerationRepository(appPrisma);
    const qaRepo = new PrismaQaRepository(appPrisma);

    const { building, faculty } = await getBuildingAndFaculty();
    const user = await seedTestUser({ facultyId: faculty.id });
    const event = await createPublishedEvent({ organizerId: user.id, buildingId: building.id, facultyId: faculty.id });
    const reg = await appPrisma.eventRegistration.create({
      data: { eventId: event.id, userId: user.id, status: 'CONFIRMADA' },
    });

    expect((await analyticsRepo.getDashboardAggregates()).totalPublishedEvents).toBeGreaterThanOrEqual(1);
    expect((await checkinRepo.findRegistrationWithEventById(reg.id))?.id).toBe(reg.id);
    expect(
      Array.isArray(await moderationRepo.findPendingProposals({ page: 1, limit: 10 })),
    ).toBe(true);
    expect(await qaRepo.findPublicQuestionsByEvent(event.id)).toEqual([]);
  });
});

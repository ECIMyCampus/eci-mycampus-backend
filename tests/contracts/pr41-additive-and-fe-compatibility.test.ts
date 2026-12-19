import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import type { AppConfig } from '../../src/config/env';
import {
  adminAnalyticsHttpModule,
  analyticsHttpModule,
  AnalyticsServiceImpl,
  type IAnalyticsRepository,
} from '../../src/modules/analytics';
import { AuthMapper } from '../../src/modules/auth/mappers/auth.mapper';
import { authHttpModule } from '../../src/modules/auth/module';
import { MicrosoftAuthService } from '../../src/modules/auth/microsoft/microsoft-auth.service';
import { HttpMicrosoftOidcClient } from '../../src/modules/auth/microsoft/microsoft-oidc.client';
import { AuthServiceImpl } from '../../src/modules/auth/services/impl/auth.service.impl';
import { AuthValidatorImpl } from '../../src/modules/auth/validators/impl/auth.validator.impl';
import { UserProfile } from '../../src/modules/auth/models/domain/user';
import { campusHttpModule } from '../../src/modules/campus';
import { CampusMapper } from '../../src/modules/campus/mappers/campus.mapper';
import { CampusServiceImpl } from '../../src/modules/campus/services/impl/campus.service.impl';
import { eventsHttpModule } from '../../src/modules/events/module';
import { EventConflictServiceImpl } from '../../src/modules/events/services/impl/event-conflict.service.impl';
import { EventsServiceImpl } from '../../src/modules/events/services/impl/events.service.impl';
import { ImageUploadServiceImpl } from '../../src/modules/events/services/impl/image-upload.service.impl';
import { EventValidatorImpl } from '../../src/modules/events/validators/impl/event.validator.impl';
import { adminModerationHttpModule, ModerationServiceImpl } from '../../src/modules/moderation';
import { NotificationsServiceImpl } from '../../src/modules/notifications/services/impl/notifications.service.impl';
import { radarHttpModule } from '../../src/modules/radar/module';
import { RadarServiceImpl } from '../../src/modules/radar/services/impl/radar.service.impl';
import { registrationsHttpModule } from '../../src/modules/registrations/module';
import { RegistrationsServiceImpl } from '../../src/modules/registrations/services/impl/registrations.service.impl';
import { usersHttpModule } from '../../src/modules/users/module';
import { UsersServiceImpl } from '../../src/modules/users/services/impl/users.service.impl';
import { SharpImageProcessor } from '../../src/shared/persistence/storage/sharp-image-processor';
import { createPrismaUnitOfWork } from '../../src/shared/persistence/prisma-transaction';
import type { ITransactionalOutboxWriter } from '../../src/shared/application/outbox';
import type { UserCapability, UserRole } from '../../src/shared/security/identity';
import { CLIENT_ID, FakeIdentityServer, TENANT } from '../auth/microsoft/support/identity-server';
import {
  buildUser as buildAuthUser,
  InMemoryRefreshTokenRepository,
  InMemoryUserRepository,
  MockPasswordHasher as AuthMockPasswordHasher,
  silentLogger,
} from '../auth/support/fixtures';
import { buildBuilding, buildFaculty, buildProgram, buildSportsFacility, InMemoryCampusRepository } from '../campus/support/fixtures';
import {
  buildEvent,
  InMemoryEventRepository,
  InMemoryRegistrationRepository as InMemoryEventRegRepository,
  InMemoryReportRepository,
  NOW as EVENTS_NOW,
  RecordingPublisher,
} from '../events/support/fixtures';
import { buildMultipartImagePayload, createRealImageBuffer, InMemoryBlobStorageAdapter } from '../helpers/image-fixtures';
import { InMemoryModerationRepository } from '../moderation/support/fixtures';
import { InMemoryNotificationRepository } from '../notifications/support/fixtures';
import { buildRadarEvent, InMemoryRadarRepository } from '../radar/support/fixtures';
import { InMemoryRegistrationRepository as InMemoryUnifiedRegRepo } from '../registrations/support/fixtures';
import {
  buildTestUser,
  InMemoryUserProfileRepository,
  MockPasswordHasher as UsersMockPasswordHasher,
} from '../users/support/fixtures';

const CONSENT_VERSION = '2026-1';
const REDIRECT = 'https://campus.escuelaing.edu.co/api/v1/auth/microsoft/callback';

const baseConfig: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
  publicWebUrl: 'https://mycampus.example.edu',
  allowLocalLogin: true,
  allowLocalRegistration: true,
  requireEmailVerification: false,
};

function extractCookies(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list
    .map((line) => line.split(';')[0])
    .filter((pair) => !pair.endsWith('='))
    .join('; ');
}

describe('PR-4.1: SRS v3.0 Additive Gaps and Frontend Non-Regression Suite', () => {
  const identity = new FakeIdentityServer();
  let app: FastifyInstance;
  let authUsers: InMemoryUserRepository;
  let authRefreshRepo: InMemoryRefreshTokenRepository;
  let usersRepo: InMemoryUserProfileRepository;
  let campusRepo: InMemoryCampusRepository;
  let eventRepo: InMemoryEventRepository;
  let unifiedRegRepo: InMemoryUnifiedRegRepo;
  let moderationRepo: InMemoryModerationRepository;
  let radarRepo: InMemoryRadarRepository;

  const FAC_SYS_ID = '11111111-1111-4111-8111-111111111111';
  const EVENT_PUB_ID = '22222222-2222-4222-8222-222222222222';
  const EVENT_SOON_ID = '33333333-3333-4333-8333-333333333333';
  const EVENT_HIBRIDA_ID = '44444444-4444-4444-8444-444444444444';
  const STUDENT_ID = '55555555-5555-4555-8555-555555555555';
  const STUDENT2_ID = '66666666-6666-4666-8666-666666666666';
  const ORGANIZER_ID = '77777777-7777-4777-8777-777777777777';
  const APPROVER_ID = '88888888-8888-4888-8888-888888888888';

  const tokenFor = (id: string, role: UserRole, permissions: UserCapability[] = [], facultyId?: string) =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@escuelaing.edu.co`,
      fullName: `Usuario ${id}`,
      role,
      permissions,
      ...(facultyId ? { facultyId } : {}),
    })}`;

  beforeAll(async () => {
    await identity.start();
  });

  afterAll(async () => {
    await identity.stop();
  });

  beforeEach(async () => {
    authUsers = new InMemoryUserRepository();
    authRefreshRepo = new InMemoryRefreshTokenRepository();
    usersRepo = new InMemoryUserProfileRepository();
    campusRepo = new InMemoryCampusRepository();
    eventRepo = new InMemoryEventRepository();
    unifiedRegRepo = new InMemoryUnifiedRegRepo();
    moderationRepo = new InMemoryModerationRepository();
    radarRepo = new InMemoryRadarRepository();

    const authHasher = new AuthMockPasswordHasher();
    const authService = new AuthServiceImpl(
      authUsers,
      new AuthValidatorImpl(authUsers),
      authHasher,
      silentLogger,
      authRefreshRepo,
      { allowLocalLogin: true, allowLocalRegistration: true, requireEmailVerification: false },
    );
    const microsoftService = new MicrosoftAuthService(
      new HttpMicrosoftOidcClient({
        clientId: CLIENT_ID,
        clientSecret: 'secreto',
        redirectUri: REDIRECT,
        allowedTenants: [TENANT],
        authorityUrl: identity.baseUrl,
      }),
      authUsers,
      authRefreshRepo,
      silentLogger,
      { allowedTenants: [TENANT], dataConsentVersion: CONSENT_VERSION },
    );

    const blobStorage = new InMemoryBlobStorageAdapter();
    const usersService = new UsersServiceImpl(
      usersRepo,
      new UsersMockPasswordHasher(),
      { info() {}, warn() {}, error() {} },
      { imageProcessor: new SharpImageProcessor(), blobStorage },
    );

    const campusService = new CampusServiceImpl(campusRepo);
    const notificationsService = new NotificationsServiceImpl(new InMemoryNotificationRepository());
    const registrationsService = new RegistrationsServiceImpl(
      unifiedRegRepo,
      notificationsService,
      () => new Date(EVENTS_NOW),
    );
    const legacyEventRegRepo = new InMemoryEventRegRepository();
    const reportsRepo = new InMemoryReportRepository();
    const fakeUow = createPrismaUnitOfWork({ $transaction: async (fn) => fn({}) });
    const fakeOutboxWriter: ITransactionalOutboxWriter = {
      enqueue: async () => {},
      enqueueBatch: async () => {},
      cancelPendingEventReminders: async () => 0,
    };
    const eventsService = new EventsServiceImpl(
      eventRepo,
      legacyEventRegRepo,
      reportsRepo,
      new EventValidatorImpl(reportsRepo),
      new RecordingPublisher(),
      new EventConflictServiceImpl(eventRepo),
      new ImageUploadServiceImpl({ imageProcessor: new SharpImageProcessor(), blobStorage }),
      () => new Date(EVENTS_NOW),
      notificationsService,
      undefined,
      registrationsService,
      fakeUow,
      fakeOutboxWriter,
    );
    const moderationService = new ModerationServiceImpl(
      moderationRepo,
      undefined,
      () => new Date(EVENTS_NOW),
      fakeUow,
      fakeOutboxWriter,
    );
    const analyticsRepo: IAnalyticsRepository = {
      getDashboardAggregates: async () => ({
        totalPublishedEvents: 1,
        totalRegistrations: 1,
        totalAttendeesCheckedIn: 0,
        averageCapacityOccupancy: 50,
        eventsByCategory: [{ category: 'ACADEMICO', count: 1 }],
        attendanceByFaculty: [
          {
            facultyId: FAC_SYS_ID,
            facultyName: 'Ingeniería de Sistemas',
            totalRegistrations: 1,
            totalCheckedIn: 0,
          },
        ],
      }),
    };
    const analyticsService = new AnalyticsServiceImpl(analyticsRepo);
    const radarService = new RadarServiceImpl(radarRepo);

    app = await buildApp(baseConfig, () => ({
      modules: [
        authHttpModule({ authService, authMapper: new AuthMapper(CONSENT_VERSION), microsoftService }),
        usersHttpModule({ usersService }),
        campusHttpModule({ campusService, campusMapper: new CampusMapper() }),
        eventsHttpModule(eventsService, baseConfig.publicWebUrl),
        adminModerationHttpModule({ moderationService }),
        analyticsHttpModule({ analyticsService }),
        adminAnalyticsHttpModule({ analyticsService }),
        radarHttpModule({ radarService }),
        registrationsHttpModule({ registrationsService }),
      ],
      dispose: async () => {},
    }));

    // Seed consistent baseline data for compatibility and aliases
    const fac = buildFaculty({ id: FAC_SYS_ID, name: 'Ingeniería de Sistemas', hexColor: '#004b19' });
    const prog = buildProgram({ id: 'prog-sys', code: 'ESIS', name: 'Ingeniería de Sistemas', facultyId: FAC_SYS_ID });
    const bld = buildBuilding({ id: 'bld-a', code: 'BLQ-A', latitude: 4.78282, longitude: -74.04252 });
    const sport = buildSportsFacility({ id: 'sport-1', code: 'CAN-FUT', latitude: 4.78308, longitude: -74.04564 });
    campusRepo.faculties.set(FAC_SYS_ID, fac);
    campusRepo.programs.set(prog.id!, prog);
    campusRepo.buildings.set(bld.id!, bld);
    campusRepo.sports.set(sport.id!, sport);

    const pubStart = new Date(EVENTS_NOW.getTime() + 10 * 3_600_000);
    const pubEnd = new Date(pubStart.getTime() + 2 * 3_600_000);
    const pubEvent = buildEvent({
      id: EVENT_PUB_ID,
      title: 'Hackathon ECI',
      organizerId: ORGANIZER_ID,
      status: 'PUBLICADO',
      requiresRegistration: true,
      maxCapacity: 1,
      availableCapacity: 1,
      startTime: pubStart,
      endTime: pubEnd,
    });
    const hibridaEvent = buildEvent({
      id: EVENT_HIBRIDA_ID,
      title: 'Charla Híbrida',
      organizerId: ORGANIZER_ID,
      status: 'PUBLICADO',
      modality: 'HIBRIDA',
      requiresRegistration: false,
      maxCapacity: null,
      availableCapacity: null,
      startTime: pubStart,
      endTime: pubEnd,
    });
    eventRepo.events.set(EVENT_PUB_ID, pubEvent);
    eventRepo.events.set(EVENT_HIBRIDA_ID, hibridaEvent);

    const soonStart = new Date(EVENTS_NOW.getTime() + 45 * 60_000);
    const soonEnd = new Date(soonStart.getTime() + 2 * 3_600_000);
    unifiedRegRepo.events.push(
      {
        id: EVENT_PUB_ID,
        title: 'Hackathon ECI',
        status: 'PUBLICADO',
        startTime: pubStart,
        endTime: pubEnd,
        maxCapacity: 1,
        availableCapacity: 1,
        organizerId: ORGANIZER_ID,
      },
      {
        id: EVENT_SOON_ID,
        title: 'Taller Próximo (<2h)',
        status: 'PUBLICADO',
        startTime: soonStart,
        endTime: soonEnd,
        maxCapacity: 5,
        availableCapacity: 5,
        organizerId: ORGANIZER_ID,
      },
    );

    moderationRepo.proposals.push({
      id: EVENT_PUB_ID,
      title: 'Hackathon ECI',
      description: 'Descripción',
      category: 'ACADEMICO',
      organizerId: ORGANIZER_ID,
      organizerName: 'Organizador',
      buildingId: 'BLQ-A',
      specificLocation: 'Salón A-101',
      startTime: pubStart.toISOString(),
      endTime: pubEnd.toISOString(),
      status: 'PUBLICADO',
      createdAt: EVENTS_NOW.toISOString(),
      urgency: 'NORMAL',
    });

    radarRepo.events = [
      buildRadarEvent({
        id: EVENT_HIBRIDA_ID,
        title: 'Charla Híbrida',
        modality: 'HIBRIDA',
        isFeatured: true,
      }),
    ];
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('aliases POST /events/:id/registrations, DELETE /events/:id/registrations/me, and POST /events/:id/cancel delegate without duplicating logic', async () => {
    const stu1 = { authorization: tokenFor(STUDENT_ID, 'ESTUDIANTE', [], FAC_SYS_ID) };
    const stu2 = { authorization: tokenFor(STUDENT2_ID, 'ESTUDIANTE', [], FAC_SYS_ID) };

    // 1) POST /events/:id/registrations reserves the only available spot (201)
    const regAlias = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${EVENT_PUB_ID}/registrations`,
      headers: stu1,
    });
    expect(regAlias.statusCode).toBe(201);
    expect(regAlias.json()).toMatchObject({
      eventId: EVENT_PUB_ID,
      userId: STUDENT_ID,
      status: 'CONFIRMADA',
    });

    // 2) Same shared rule: another student tries reserving via legacy route or alias and receives 409 (full capacity)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/registrations/events/${EVENT_PUB_ID}`,
          headers: stu2,
        })
      ).statusCode,
    ).toBe(409);

    // 3) DELETE /events/:id/registrations/me frees the spot and allows stu2 to register via /events/:id/register
    const cancelAlias = await app.inject({
      method: 'DELETE',
      url: `/api/v1/events/${EVENT_PUB_ID}/registrations/me`,
      headers: stu1,
    });
    expect(cancelAlias.statusCode).toBe(200);
    expect(cancelAlias.json()).toEqual({ message: 'Inscripción cancelada y cupo liberado exitosamente.' });

    const stu2Reserve = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${EVENT_PUB_ID}/register`,
      headers: stu2,
    });
    expect(stu2Reserve.statusCode).toBe(201);

    // 4) Window < 2h applies identically on DELETE /events/:id/registrations/me (409)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${EVENT_SOON_ID}/registrations`,
          headers: stu1,
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/events/${EVENT_SOON_ID}/registrations/me`,
          headers: stu1,
        })
      ).statusCode,
    ).toBe(409);

    // 5) POST /events/:id/cancel delegates to the same use case as PATCH /events/:id/cancel
    const cancelEventAlias = await app.inject({
      method: 'POST',
      url: `/api/v1/events/${EVENT_PUB_ID}/cancel`,
      headers: { authorization: tokenFor(ORGANIZER_ID, 'DOCENTE', ['PUBLICADOR']) },
      payload: { reason: 'Cancelación por mantenimiento eléctrico en auditorio' },
    });
    expect(cancelEventAlias.statusCode).toBe(200);
    expect(cancelEventAlias.json()).toMatchObject({
      id: EVENT_PUB_ID,
      status: 'CANCELADO',
    });
    expect(eventRepo.events.get(EVENT_PUB_ID)?.isFeatured).toBe(false);
  });

  it('alias POST /auth/microsoft/accept matches /auth/microsoft/aceptar preserving cookies and validations', async () => {
    const startRes = await app.inject({ method: 'GET', url: '/api/v1/auth/microsoft?volver=/agenda' });
    expect(startRes.statusCode).toBe(302);
    const redirectAuth = new URL(String(startRes.headers.location));
    const state = redirectAuth.searchParams.get('state')!;
    const nonce = redirectAuth.searchParams.get('nonce')!;
    identity.tokenBehavior = {
      idToken: await identity.idToken({
        oid: 'oid-accept-alias',
        email: 'nuevo.alias@mail.escuelaing.edu.co',
        name: 'Nuevo Usuario Alias',
        tid: TENANT,
        nonce,
      }),
    };

    const cbRes = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/microsoft/callback?code=ms-code-accept-alias&state=${encodeURIComponent(state)}`,
      headers: { cookie: extractCookies(startRes) },
    });
    expect(cbRes.statusCode).toBe(302);
    const pendingCookie = extractCookies(cbRes);

    // Rejects acceptacion: false identically (409)
    const declined = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/microsoft/accept',
      headers: { cookie: pendingCookie },
      payload: { aceptacion: false, version: CONSENT_VERSION },
    });
    expect(declined.statusCode).toBe(409);

    // Accepts via English alias /microsoft/accept -> 200 { token, user, volver }
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/microsoft/accept',
      headers: { cookie: pendingCookie },
      payload: { aceptacion: true, version: CONSENT_VERSION, volver: '/eventos' },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({
      token: expect.any(String),
      volver: '/eventos',
      user: {
        email: 'nuevo.alias@mail.escuelaing.edu.co',
        affiliation: 'ESTUDIANTE',
        permissions: [],
        role: 'ESTUDIANTE',
        isAuthorizedOrganizer: false,
      },
    });
  });

  it('aliases PATCH /users/me and GET /admin/analytics/dashboard match existing routes without reintroducing DELETE /users/me', async () => {
    const user = buildTestUser({ id: STUDENT_ID });
    usersRepo.users.set(user.id!, user);
    const studentToken = tokenFor(STUDENT_ID, 'ESTUDIANTE', []);

    const patchMe = await app.inject({
      method: 'PATCH',
      url: '/api/v1/users/me',
      headers: { authorization: studentToken },
      payload: { academicProgram: 'Ingeniería Eléctrica', semester: 5, emailReminders: false },
    });
    expect(patchMe.statusCode).toBe(200);
    expect(patchMe.json()).toMatchObject({
      id: STUDENT_ID,
      academicProgram: 'Ingeniería Eléctrica',
      semester: 5,
      emailReminders: false,
    });

    // DELETE /users/me remains removed (404, CI-01 / D-45)
    expect(
      (await app.inject({ method: 'DELETE', url: '/api/v1/users/me', headers: { authorization: studentToken } }))
        .statusCode,
    ).toBe(404);

    // Analytics alias /api/v1/admin/analytics/dashboard: 403 for student, identical 200 for approver
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/admin/analytics/dashboard',
          headers: { authorization: studentToken },
        })
      ).statusCode,
    ).toBe(403);

    const approverHeaders = { authorization: tokenFor(APPROVER_ID, 'DOCENTE', ['APROBADOR']) };
    const legacyDash = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/dashboard',
      headers: approverHeaders,
    });
    const adminDash = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/analytics/dashboard',
      headers: approverHeaders,
    });
    expect(legacyDash.statusCode).toBe(200);
    expect(adminDash.statusCode).toBe(200);
    expect(adminDash.json()).toEqual(legacyDash.json());
  });

  it('Frontend Contract Non-Regression Suite (eci-mycampus-web/src/lib/api.ts + section 3.3 + error DTO)', async () => {
    // Seed login + user profile
    const authHasher = new AuthMockPasswordHasher();
    const feUserAuth = buildAuthUser({
      id: STUDENT_ID,
      email: 'fe.student@mail.escuelaing.edu.co',
      passwordHash: await authHasher.hash('Password123'),
      role: 'ESTUDIANTE',
      capabilities: [],
      isEmailVerified: true,
    });
    authUsers.users.set(feUserAuth.id!, feUserAuth);

    const feUserProfile = buildTestUser({
      id: STUDENT_ID,
      email: 'fe.student@mail.escuelaing.edu.co',
      profile: new UserProfile({
        fullName: 'Estudiante FE',
        facultyId: FAC_SYS_ID,
        academicProgram: 'Ingeniería de Sistemas',
        interests: [],
        avatarUrl: null,
        useMicrosoftPhoto: true,
        emailReminders: true,
        isAuthorizedOrganizer: false,
        habeasDataAcceptedAt: new Date('2026-01-01T00:00:00.000Z'),
      }),
    });
    usersRepo.users.set(STUDENT_ID, feUserProfile);

    // 1) POST /auth/login -> { token, user } with legacy + additive fields
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'fe.student@mail.escuelaing.edu.co', password: 'Password123' },
    });
    expect(loginRes.statusCode).toBe(200);
    expect(loginRes.headers['x-request-id']).toBeTruthy();
    const loginBody = loginRes.json();
    expect(loginBody.token).toEqual(expect.any(String));
    expect(loginBody.user).toMatchObject({
      id: STUDENT_ID,
      email: 'fe.student@mail.escuelaing.edu.co',
      role: 'ESTUDIANTE',
      affiliation: 'ESTUDIANTE',
      permissions: [],
      isAuthorizedOrganizer: false,
    });
    const bearer = `Bearer ${loginBody.token as string}`;
    const cookies = extractCookies(loginRes);

    // 2) POST /auth/refresh & GET /auth/me
    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { cookie: cookies },
      payload: {},
    });
    expect(refreshRes.statusCode).toBe(200);
    expect(refreshRes.json()).toMatchObject({
      token: expect.any(String),
      role: 'ESTUDIANTE',
      affiliation: 'ESTUDIANTE',
      permissions: [],
      isAuthorizedOrganizer: false,
    });

    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: bearer },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json()).toMatchObject({ id: STUDENT_ID, isAuthorizedOrganizer: false });

    // 3) GET /users/me, PATCH /users/me/profile (incl. useMicrosoftPhoto), PUT/DELETE /users/me/photo, GET /users/me/data (§3.3)
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/users/me', headers: { authorization: bearer } })).statusCode,
    ).toBe(200);

    const profileRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/users/me/profile',
      headers: { authorization: bearer },
      payload: {
        academicProgram: 'Ingeniería de Sistemas',
        semester: 4,
        useMicrosoftPhoto: false,
        emailReminders: true,
      },
    });
    expect(profileRes.statusCode).toBe(200);
    expect(profileRes.json()).toMatchObject({ useMicrosoftPhoto: false, semester: 4 });

    const rawPhoto = await createRealImageBuffer('jpeg', { width: 120, height: 120, withExif: true });
    const multipartPhoto = buildMultipartImagePayload({
      fileBuffer: rawPhoto,
      mimeType: 'image/jpeg',
      filename: 'avatar.jpg',
    });
    const putPhotoRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/users/me/photo',
      headers: { authorization: bearer, 'content-type': multipartPhoto.contentType },
      payload: multipartPhoto.payload,
    });
    expect(putPhotoRes.statusCode).toBe(200);
    expect(putPhotoRes.json().avatarUrl).toEqual(expect.any(String));
    const rawMeta = await sharp(rawPhoto).metadata();
    expect(rawMeta.exif).toBeDefined();

    const delPhotoRes = await app.inject({
      method: 'DELETE',
      url: '/api/v1/users/me/photo',
      headers: { authorization: bearer },
    });
    expect(delPhotoRes.statusCode).toBe(204);

    // Section 3.3 transient exception preserved intact
    const myDataRes = await app.inject({
      method: 'GET',
      url: '/api/v1/users/me/data',
      headers: { authorization: bearer },
    });
    expect(myDataRes.statusCode).toBe(200);
    expect(myDataRes.headers.deprecation).toBe('true');
    expect(myDataRes.headers['cache-control']).toBe('private, no-store');
    expect(myDataRes.json().user.id).toBe(STUDENT_ID);

    // 4) GET /radar/, GET /events/:id ('HIBRIDA' accepted)
    const radarRes = await app.inject({
      method: 'GET',
      url: '/api/v1/radar/',
      headers: { authorization: bearer },
    });
    expect(radarRes.statusCode).toBe(200);
    expect(radarRes.json()).toMatchObject({
      data: [expect.objectContaining({ id: EVENT_HIBRIDA_ID, modality: 'HIBRIDA', isFeatured: true })],
      pagination: { page: 1, limit: 10, total: 1, totalPages: 1 },
      activeEventsCount: expect.any(Number),
      upcomingEventsCount: expect.any(Number),
    });

    const eventDetailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${EVENT_HIBRIDA_ID}`,
      headers: { authorization: bearer },
    });
    expect(eventDetailRes.statusCode).toBe(200);
    expect(eventDetailRes.json()).toMatchObject({
      id: EVENT_HIBRIDA_ID,
      modality: 'HIBRIDA',
      organizerId: ORGANIZER_ID,
      temporalStatus: expect.any(String),
      isLive: expect.any(Boolean),
    });

    // 5) POST/DELETE /registrations/events/:id & GET /registrations/itinerary
    const regFe = await app.inject({
      method: 'POST',
      url: `/api/v1/registrations/events/${EVENT_PUB_ID}`,
      headers: { authorization: bearer },
    });
    expect(regFe.statusCode).toBe(201);
    const itineraryRes = await app.inject({
      method: 'GET',
      url: '/api/v1/registrations/itinerary',
      headers: { authorization: bearer },
    });
    expect(itineraryRes.statusCode).toBe(200);
    expect(itineraryRes.json()).toHaveLength(1);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/registrations/events/${EVENT_PUB_ID}`,
          headers: { authorization: bearer },
        })
      ).statusCode,
    ).toBe(200);

    // 6) GET /campus/{buildings,sports,faculties,programs}
    for (const campusPath of [
      '/api/v1/campus/buildings',
      '/api/v1/campus/sports',
      '/api/v1/campus/faculties',
      '/api/v1/campus/programs',
    ]) {
      const r = await app.inject({ method: 'GET', url: campusPath });
      expect(r.statusCode).toBe(200);
      expect(Array.isArray(r.json())).toBe(true);
      expect(r.headers.etag).toBeTruthy();
      expect(r.headers['cache-control']).toBe('public, max-age=300');
    }

    // 7) Global error DTO preserved ({ status, error, mensaje, path, timestamp, detalles })
    const errRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/users/me/profile',
      headers: { authorization: bearer },
      payload: { semester: 99 },
    });
    expect(errRes.statusCode).toBe(400);
    expect(errRes.headers['x-request-id']).toBeTruthy();
    expect(errRes.json()).toMatchObject({
      status: 400,
      error: 'Bad Request',
      mensaje: expect.any(String),
      path: '/api/v1/users/me/profile',
      timestamp: expect.any(String),
      detalles: [expect.objectContaining({ campo: expect.any(String), mensaje: expect.any(String) })],
    });
    expect(errRes.json().message).toBeUndefined();
    expect(errRes.json().details).toBeUndefined();

    // 8) POST /auth/logout
    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: extractCookies(refreshRes) },
      payload: {},
    });
    expect(logoutRes.statusCode).toBe(200);
  });
});

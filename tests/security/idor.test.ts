import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import type { AppConfig } from '../../src/config/env';
import {
  analyticsHttpModule,
  AnalyticsServiceImpl,
  type IAnalyticsRepository,
} from '../../src/modules/analytics';
import {
  checkinHttpModule,
  CheckinServiceImpl,
  type ICheckinRepository,
} from '../../src/modules/checkin';
import { eventsHttpModule } from '../../src/modules/events/module';
import { EventsServiceImpl } from '../../src/modules/events/services/impl/events.service.impl';
import { EventValidatorImpl } from '../../src/modules/events/validators/impl/event.validator.impl';
import { moderationHttpModule } from '../../src/modules/moderation/module';
import { ModerationServiceImpl } from '../../src/modules/moderation/services/impl/moderation.service.impl';
import { notificationsHttpModule } from '../../src/modules/notifications/module';
import { NotificationsServiceImpl } from '../../src/modules/notifications/services/impl/notifications.service.impl';
import { qaHttpModule, QaServiceImpl, type IQaRepository } from '../../src/modules/qa';
import type { INotificationUserLifecyclePort } from '../../src/shared/application/outbox';
import { createPrismaUnitOfWork } from '../../src/shared/persistence/prisma-transaction';
import { registrationsHttpModule } from '../../src/modules/registrations/module';
import { RegistrationsServiceImpl } from '../../src/modules/registrations/services/impl/registrations.service.impl';
import { usersHttpModule, adminPermissionsHttpModule } from '../../src/modules/users/module';
import { UsersServiceImpl } from '../../src/modules/users/services/impl/users.service.impl';
import { auditHttpModule } from '../../src/modules/audit/module';
import type { IAuditRepository } from '../../src/modules/audit/repositories/audit.repository';
import { AuditServiceImpl } from '../../src/modules/audit/services/impl/audit.service.impl';
import { campusHttpModule } from '../../src/modules/campus/module';
import { CampusMapper } from '../../src/modules/campus/mappers/campus.mapper';
import { CampusServiceImpl } from '../../src/modules/campus/services/impl/campus.service.impl';
import type { UserCapability, UserRole } from '../../src/shared/security/identity';
import { buildBuilding, InMemoryCampusRepository } from '../campus/support/fixtures';
import {
  buildEvent,
  InMemoryEventRepository,
  createUnifiedRegistrationsServiceForEventsTests,
  InMemoryRegistrationRepository as InMemoryEventRegRepository,
  InMemoryReportRepository,
  RecordingPublisher,
} from '../events/support/fixtures';
import { InMemoryModerationRepository } from '../moderation/support/fixtures';
import { InMemoryNotificationRepository } from '../notifications/support/fixtures';
import { InMemoryRegistrationRepository } from '../registrations/support/fixtures';
import { buildTestUser, InMemoryUserProfileRepository, MockPasswordHasher } from '../users/support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  qrHmacSecret: 'test_qr_hmac_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

const USER_A = 'user-a-1111';
const USER_B = 'user-b-2222';
const DOCENTE_OTHER = 'docente-ajeno-3333';

const DRAFT_EVENT_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const PUB_EVENT_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
const PENDING_EVENT_ID = 'ffffffff-6666-4666-8666-666666666666';
const REG_ID = 'cccccccc-3333-4333-8333-333333333333';
const QUESTION_ID = 'dddddddd-4444-4444-8444-444444444444';
const NOTIF_A_ID = 'eeeeeeee-5555-4555-8555-555555555555';

describe('Anti-IDOR protection and isolation between two distinct users', () => {
  let app: FastifyInstance;
  let eventsRepo: InMemoryEventRepository;
  let regRepo: InMemoryRegistrationRepository;
  let notifRepo: InMemoryNotificationRepository;
  let checkinService: CheckinServiceImpl;

  const tokenFor = (id: string, role = 'ESTUDIANTE', permissions: string[] = []) =>
    `Bearer ${app.jwt.sign({ id, email: `${id}@mail.escuelaing.edu.co`, fullName: `User ${id}`, role, permissions })}`;

  beforeEach(async () => {
    eventsRepo = new InMemoryEventRepository();
    const eventRegRepo = new InMemoryEventRegRepository();
    const reportRepo = new InMemoryReportRepository();
    const publisher = new RecordingPublisher();
    const eventsService = new EventsServiceImpl(
      eventsRepo,
      eventRegRepo,
      reportRepo,
      new EventValidatorImpl(reportRepo),
      publisher,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      createUnifiedRegistrationsServiceForEventsTests(eventsRepo, eventRegRepo, undefined, () => new Date()),
    );

    const startFuture = new Date(Date.now() + 86_400_000 * 3);
    const endFuture = new Date(startFuture.getTime() + 7_200_000);

    eventsRepo.events.set(
      DRAFT_EVENT_ID,
      buildEvent({
        id: DRAFT_EVENT_ID,
        organizerId: USER_A,
        status: 'BORRADOR',
        startTime: startFuture,
        endTime: endFuture,
        originalEndTime: endFuture,
      }),
    );
    eventsRepo.events.set(
      PUB_EVENT_ID,
      buildEvent({
        id: PUB_EVENT_ID,
        organizerId: USER_A,
        status: 'PUBLICADO',
        startTime: startFuture,
        endTime: endFuture,
        originalEndTime: endFuture,
      }),
    );
    eventsRepo.events.set(
      PENDING_EVENT_ID,
      buildEvent({
        id: PENDING_EVENT_ID,
        organizerId: USER_A,
        status: 'PENDIENTE_APROBACION',
        startTime: new Date(startFuture.getTime() + 86_400_000),
        endTime: new Date(endFuture.getTime() + 86_400_000),
        originalEndTime: new Date(endFuture.getTime() + 86_400_000),
      }),
    );

    regRepo = new InMemoryRegistrationRepository();
    regRepo.events.push({
      id: PUB_EVENT_ID,
      title: 'Evento de A',
      organizerId: USER_A,
      status: 'PUBLICADO',
      maxCapacity: 50,
      availableCapacity: 49,
      startTime: startFuture,
      endTime: endFuture,
    });
    regRepo.registrations.push({
      id: REG_ID,
      eventId: PUB_EVENT_ID,
      userId: USER_A,
      status: 'CONFIRMADA',
      registeredAt: new Date().toISOString(),
      cancelledAt: null,
      eventTitle: 'Evento de A',
      startTime: startFuture.toISOString(),
      endTime: endFuture.toISOString(),
      buildingId: 'BLQ-A',
      specificLocation: 'A-101',
    });
    regRepo.favorites.push({ eventId: PUB_EVENT_ID, userId: USER_A, createdAt: new Date().toISOString() });
    regRepo.attendeesMap.set(PUB_EVENT_ID, [
      {
        registrationId: REG_ID,
        userId: USER_A,
        fullName: 'Usuario A',
        email: `${USER_A}@mail.escuelaing.edu.co`,
        registeredAt: new Date().toISOString(),
        status: 'CONFIRMADA',
      },
    ]);

    notifRepo = new InMemoryNotificationRepository();
    notifRepo.notifications.push({
      id: NOTIF_A_ID,
      userId: USER_A,
      title: 'Privada de A',
      message: 'Solo para A',
      type: 'INFO',
      isRead: false,
      readAt: null,
      linkUrl: null,
      createdAt: new Date().toISOString(),
    });

    const usersRepo = new InMemoryUserProfileRepository();
    usersRepo.users.set(USER_A, buildTestUser({ id: USER_A, email: `${USER_A}@mail.escuelaing.edu.co` }));
    usersRepo.users.set(USER_B, buildTestUser({ id: USER_B, email: `${USER_B}@mail.escuelaing.edu.co` }));

    const startCheckinActive = new Date(Date.now() - 15 * 60_000);
    const endCheckinActive = new Date(Date.now() + 2 * 3_600_000);
    let checkinRegStatus = 'CONFIRMADA';

    const checkinRepo: ICheckinRepository = {
      findRegistrationWithEventById: async (registrationId) =>
        registrationId === REG_ID
          ? {
              id: REG_ID,
              eventId: PUB_EVENT_ID,
              userId: USER_A,
              status: checkinRegStatus,
              event: {
                id: PUB_EVENT_ID,
                title: 'Evento de A',
                organizerId: USER_A,
                status: 'PUBLICADO',
                startTime: startCheckinActive,
                endTime: endCheckinActive,
                originalEndTime: endCheckinActive,
              },
            }
          : null,
      markAttendanceWithAudit: async ({ registrationId, previousStatus }) => {
        if (registrationId === REG_ID && checkinRegStatus === previousStatus) {
          checkinRegStatus = 'ASISTIO';
          return true;
        }
        return false;
      },
      findAttendeeFullName: async () => 'Usuario A',
    };

    const qaRepo: IQaRepository = {
      findEventSummaryById: async (eventId) => {
        if (eventId === DRAFT_EVENT_ID) {
          return { id: DRAFT_EVENT_ID, status: 'BORRADOR', organizerId: USER_A };
        }
        if (eventId === PUB_EVENT_ID) {
          return { id: PUB_EVENT_ID, status: 'PUBLICADO', organizerId: USER_A };
        }
        return null;
      },
      findPublicQuestionsByEvent: async () => [
        {
          id: QUESTION_ID,
          eventId: DRAFT_EVENT_ID,
          userId: USER_A,
          authorName: 'Usuario A',
          question: 'Pregunta en borrador',
          answer: null,
          answeredBy: null,
          answeredAt: null,
          isPublic: true,
          createdAt: new Date(),
        },
      ],
      createQuestion: async (data) => ({
        id: QUESTION_ID,
        ...data,
        answer: null,
        answeredBy: null,
        answeredAt: null,
        createdAt: new Date(),
      }),
      lockQuestionForUpdate: async () => {},
      findQuestionWithEventById: async (questionId) =>
        questionId === QUESTION_ID
          ? {
              id: QUESTION_ID,
              eventId: PUB_EVENT_ID,
              isPublic: true,
              event: { organizerId: USER_A, status: 'PUBLICADO' },
            }
          : null,
      findAllQuestionsByEvent: async () => [],
      answerQuestion: async (data) => ({
        id: QUESTION_ID,
        eventId: PUB_EVENT_ID,
        userId: USER_A,
        authorName: 'Usuario A',
        question: 'Pregunta en borrador',
        answer: data.answer,
        answeredBy: data.answeredBy,
        answeredAt: data.answeredAt,
        isPublic: true,
        createdAt: new Date(),
      }),
      editAnswer: async () => {
        throw new Error('Not used in IDOR test');
      },
      setQuestionVisibility: async () => {
        throw new Error('Not used in IDOR test');
      },
      logVisibilityAudit: async () => {},
    };

    checkinService = new CheckinServiceImpl(
      checkinRepo,
      config.qrHmacSecret!,
    );

    const moderationRepo = new InMemoryModerationRepository();
    const startFutureMod = new Date(Date.now() + 86_400_000 * 4).toISOString();
    const endFutureMod = new Date(Date.now() + 86_400_000 * 4 + 7_200_000).toISOString();
    moderationRepo.proposals = [
      {
        id: PENDING_EVENT_ID,
        title: 'Propuesta Pendiente de A',
        description: 'Revisión de moderación',
        category: 'ACADEMICO',
        organizerId: USER_A,
        organizerName: 'User A',
        buildingId: 'BLQ-A',
        specificLocation: 'A-205',
        startTime: startFutureMod,
        endTime: endFutureMod,
        status: 'PENDIENTE_APROBACION',
        createdAt: new Date().toISOString(),
        urgency: 'NORMAL',
      },
      {
        id: DRAFT_EVENT_ID,
        title: 'Borrador Privado de A',
        description: 'No debe filtrarse a moderación',
        category: 'ACADEMICO',
        organizerId: USER_A,
        organizerName: 'User A',
        buildingId: 'BLQ-A',
        specificLocation: 'A-206',
        startTime: startFutureMod,
        endTime: endFutureMod,
        status: 'BORRADOR',
        createdAt: new Date().toISOString(),
        urgency: 'NORMAL',
      },
    ];

    app = await buildApp(config, () => ({
      modules: [
        eventsHttpModule(eventsService),
        registrationsHttpModule({
          registrationsService: new RegistrationsServiceImpl(regRepo),
        }),
        checkinHttpModule({ checkinService }),
        qaHttpModule({
        qaService: new QaServiceImpl(
          qaRepo,
          undefined,
          createPrismaUnitOfWork({ $transaction: async (fn) => fn({}) }),
        ),
      }),
        notificationsHttpModule({ notificationsService: new NotificationsServiceImpl(notifRepo) }),
        usersHttpModule({
          usersService: new UsersServiceImpl(usersRepo, new MockPasswordHasher(), {
            info() {},
            warn() {},
            error() {},
          }),
        }),
        moderationHttpModule({ moderationService: new ModerationServiceImpl(moderationRepo) }),
      ],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  it('prevents user B from reading or exporting user A drafts and preserves generic D-09 OpenGraph', async () => {
    const authB = { authorization: tokenFor(USER_B) };

    expect((await app.inject({ method: 'GET', url: `/api/v1/events/${DRAFT_EVENT_ID}`, headers: authB })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/events/${DRAFT_EVENT_ID}/calendar.ics`, headers: authB }))
        .statusCode,
    ).toBe(404);
    const ogRes = await app.inject({ method: 'GET', url: `/api/v1/events/${DRAFT_EVENT_ID}/opengraph`, headers: authB });
    expect(ogRes.statusCode).toBe(200);
    expect(ogRes.body).not.toContain('Borrador Secreto A');

    // The owner (user A) can view it
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/events/${DRAFT_EVENT_ID}`, headers: { authorization: tokenFor(USER_A) } }))
        .statusCode,
    ).toBe(200);
  });

  it('prevents user B from editing, extending, relocating, cancelling, or duplicating user A events', async () => {
    const authB = { authorization: tokenFor(USER_B) };
    const startNew = new Date(Date.now() + 86_400_000 * 5).toISOString();
    const endNew = new Date(Date.now() + 86_400_000 * 5 + 3_600_000).toISOString();

    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/v1/events/${PUB_EVENT_ID}`,
          headers: authB,
          payload: { title: 'Secuestrado' },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${PUB_EVENT_ID}/extend`,
          headers: authB,
          payload: { newEndTime: endNew },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${PUB_EVENT_ID}/relocate`,
          headers: authB,
          payload: { buildingId: 'BLQ-B', specificLocation: 'B-101' },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${PUB_EVENT_ID}/cancel`,
          headers: authB,
          payload: { reason: 'Cancelación ajena' },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${PUB_EVENT_ID}/duplicate`,
          headers: authB,
          payload: { startTime: startNew, endTime: endNew },
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${DRAFT_EVENT_ID}/duplicate`,
          headers: authB,
          payload: { startTime: startNew, endTime: endNew },
        })
      ).statusCode,
    ).toBe(404);

    // INVITADO cannot duplicate or create either
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${PUB_EVENT_ID}/duplicate`,
          headers: { authorization: tokenFor('inv-1', 'INVITADO') },
          payload: { startTime: startNew, endTime: endNew },
        })
      ).statusCode,
    ).toBe(403);
  });

  it('prevents user B from viewing attendees, cancelling registration, or reading user A itinerary/favorites', async () => {
    const authB = { authorization: tokenFor(USER_B) };

    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/registrations/events/${PUB_EVENT_ID}/attendees`, headers: authB }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/registrations/events/${PUB_EVENT_ID}/attendees/export`,
          headers: authB,
        })
      ).statusCode,
    ).toBe(403);

    // Cancelling from user B does not affect A's registration (returns 404 because B is not registered)
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/v1/registrations/events/${PUB_EVENT_ID}`, headers: authB }))
        .statusCode,
    ).toBe(404);
    expect(regRepo.registrations.find((r) => r.id === REG_ID)?.status).toBe('CONFIRMADA');

    // B's itinerary and favorites are empty even though A has data
    const itineraryB = await app.inject({ method: 'GET', url: '/api/v1/registrations/itinerary', headers: authB });
    expect(itineraryB.statusCode).toBe(200);
    expect(itineraryB.json()).toEqual([]);

    const favsB = await app.inject({ method: 'GET', url: '/api/v1/registrations/favorites', headers: authB });
    expect(favsB.statusCode).toBe(200);
    expect(favsB.json()).toEqual([]);
  });

  it('prevents obtaining someone else\'s QR credential (404 anti-IDOR) or checking in without ownership or APROBADOR', async () => {
    const credA = await checkinService.generateCredential(REG_ID, USER_A);

    // User B cannot enumerate or request the QR credential for A's registration (404 anti-IDOR)
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/checkin/credential/${REG_ID}`,
          headers: { authorization: tokenFor(USER_B) },
        })
      ).statusCode,
    ).toBe(404);

    // A DOCENTE who is NOT the event organizer cannot check in for someone else's event
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/checkin/scan',
          headers: { authorization: tokenFor(DOCENTE_OTHER, 'DOCENTE', ['PUBLICADOR']) },
          payload: { token: credA.token },
        })
      ).statusCode,
    ).toBe(403);

    // A pure ADMINISTRADOR (without APROBADOR or ownership) also cannot check in or list attendees/Q&A
    const pureAdminHeader = { authorization: tokenFor('admin-pure', 'ADMIN', ['ADMINISTRADOR']) };
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/checkin/scan',
          headers: pureAdminHeader,
          payload: { token: credA.token },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/registrations/events/${PUB_EVENT_ID}/attendees`,
          headers: pureAdminHeader,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/qa/questions/${QUESTION_ID}/answer`,
          headers: pureAdminHeader,
          payload: { answer: 'Intento sin propiedad' },
        })
      ).statusCode,
    ).toBe(403);

    // The actual organizer (USER_A) can check in within the active window
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/checkin/scan',
          headers: { authorization: tokenFor(USER_A, 'ESTUDIANTE') },
          payload: { token: credA.token },
        })
      ).statusCode,
    ).toBe(200);
  });

  it('prevents accessing someone else\'s draft Q&A or answering questions as an unrelated teacher', async () => {
    const authB = { authorization: tokenFor(USER_B) };

    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/qa/events/${DRAFT_EVENT_ID}/questions`, headers: authB }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/qa/events/${DRAFT_EVENT_ID}/questions`,
          headers: authB,
          payload: { question: '¿Se filtra un borrador?' },
        })
      ).statusCode,
    ).toBe(404);

    // An unrelated teacher cannot answer Q&A for user A's events
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/qa/questions/${QUESTION_ID}/answer`,
          headers: { authorization: tokenFor(DOCENTE_OTHER, 'DOCENTE') },
          payload: { answer: 'Respuesta no autorizada' },
        })
      ).statusCode,
    ).toBe(403);
  });

  it('isolates notifications, own profile, and admin routes between users', async () => {
    const authB = { authorization: tokenFor(USER_B) };

    // Notifications: B cannot see A's notifications or mark A's notification as read
    const listB = await app.inject({ method: 'GET', url: '/api/v1/notifications', headers: authB });
    expect(listB.statusCode).toBe(200);
    expect(listB.json().notifications).toEqual([]);

    expect(
      (await app.inject({ method: 'PATCH', url: `/api/v1/notifications/${NOTIF_A_ID}/read`, headers: authB }))
        .statusCode,
    ).toBe(404);
    expect(notifRepo.notifications[0].isRead).toBe(false);

    // Profile: B always reads their own profile and cannot view/modify users via admin routes
    const meB = await app.inject({ method: 'GET', url: '/api/v1/users/me', headers: authB });
    expect(meB.statusCode).toBe(200);
    expect(meB.json().id).toBe(USER_B);

    expect((await app.inject({ method: 'GET', url: `/api/v1/users/admin/${USER_A}`, headers: authB })).statusCode).toBe(
      403,
    );
    expect((await app.inject({ method: 'GET', url: '/api/v1/moderation/summary', headers: authB })).statusCode).toBe(
      403,
    );
  });

  it('isolates drafts and mutations from unrelated APROBADOR/ADMINISTRADOR and blocks self-approval (PR-1.5B)', async () => {
    const otherApprover = { authorization: tokenFor('approver-ajeno', 'MODERADOR', ['APROBADOR']) };
    const pureAdmin = { authorization: tokenFor('admin-pure-sec', 'ADMIN', ['ADMINISTRADOR']) };
    const ownerApprover = { authorization: tokenFor(USER_A, 'DOCENTE', ['APROBADOR']) };
    const startNew = new Date(Date.now() + 86_400_000 * 6).toISOString();
    const endNew = new Date(Date.now() + 86_400_000 * 6 + 3_600_000).toISOString();

    // Someone else's draft hidden (404) even for APROBADOR and ADMINISTRADOR
    for (const headers of [otherApprover, pureAdmin]) {
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/events/${DRAFT_EVENT_ID}`, headers })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/events/${DRAFT_EVENT_ID}/calendar.ics`, headers })).statusCode,
      ).toBe(404);
      expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/events/${DRAFT_EVENT_ID}/duplicate`,
          headers,
          payload: { startTime: startNew, endTime: endNew },
        })
      ).statusCode,
    ).toBe(404);
      expect(
        (await app.inject({ method: 'GET', url: `/api/v1/qa/events/${DRAFT_EVENT_ID}/questions`, headers })).statusCode,
      ).toBe(404);

      // Lifecycle mutations restricted exclusively to the owner (403)
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/v1/events/${PUB_EVENT_ID}`,
            headers,
            payload: { title: 'Secuestrado por capacidad' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${PUB_EVENT_ID}/extend`,
            headers,
            payload: { newEndTime: endNew },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${PUB_EVENT_ID}/relocate`,
            headers,
            payload: { buildingId: 'BLQ-B', specificLocation: 'B-202' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/v1/events/${PUB_EVENT_ID}/cancel`,
            headers,
            payload: { reason: 'Cancelación sin propiedad' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/events/${PUB_EVENT_ID}/duplicate`,
            headers,
            payload: { startTime: startNew, endTime: endNew },
          })
        ).statusCode,
      ).toBe(403);
    }

    // Drafts are never accessible under /moderation even for APROBADOR
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/moderation/proposals/${DRAFT_EVENT_ID}`,
          headers: otherApprover,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/proposals/${DRAFT_EVENT_ID}/approve`,
          headers: otherApprover,
        })
      ).statusCode,
    ).toBe(404);

    // Pure ADMINISTRADOR can read PENDIENTE_APROBACION in events (200), but cannot moderate (403)
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/events/${PENDING_EVENT_ID}`,
          headers: pureAdmin,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/moderation/summary', headers: pureAdmin })).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/proposals/${PENDING_EVENT_ID}/approve`,
          headers: pureAdmin,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${PENDING_EVENT_ID}/approve`,
          headers: pureAdmin,
        })
      ).statusCode,
    ).toBe(403);

    // The owner with APROBADOR cannot self-approve or self-reject (403)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/proposals/${PENDING_EVENT_ID}/approve`,
          headers: ownerApprover,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/moderation/proposals/${PENDING_EVENT_ID}/reject`,
          headers: ownerApprover,
          payload: { reason: 'Intento de autorrechazo sobre mi propuesta.' },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${PENDING_EVENT_ID}/approve`,
          headers: ownerApprover,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/events/${PENDING_EVENT_ID}/reject`,
          headers: ownerApprover,
          payload: { reason: 'Intento de autorrechazo en eventos.' },
        })
      ).statusCode,
    ).toBe(403);
  });
});

describe('Vertical access control, APROBADOR/ADMINISTRADOR separation, and CI-08 (PR-1.5C)', () => {
  let app: FastifyInstance;
  let usersRepo: InMemoryUserProfileRepository;
  let campusRepo: InMemoryCampusRepository;

  const STUDENT_ID = '11111111-1111-4111-8111-000000000001';
  const DOCENTE_ID = '11111111-1111-4111-8111-000000000002';
  const PUBLISHER_ID = '11111111-1111-4111-8111-000000000003';
  const APPROVER_ID = '11111111-1111-4111-8111-000000000004';
  const PURE_ADMIN_ID = '11111111-1111-4111-8111-000000000005';
  const BOTH_ID = '11111111-1111-4111-8111-000000000006';
  const BUILDING_ID = '22222222-2222-4222-8222-000000000001';

  const jwtFor = (id: string, role?: UserRole, permissions?: UserCapability[]) => {
    const user = usersRepo.users.get(id)!;
    return `Bearer ${app.jwt.sign({
      id,
      email: user.email,
      affiliation: user.affiliation,
      permissions: permissions ?? [...user.capabilities],
      tokenVersion: user.tokenVersion,
      role: role ?? user.role,
    })}`;
  };

  beforeEach(async () => {
    usersRepo = new InMemoryUserProfileRepository();
    usersRepo.users.set(STUDENT_ID, buildTestUser({ id: STUDENT_ID, email: 'est@mail.escuelaing.edu.co', capabilities: [] }));
    usersRepo.users.set(
      DOCENTE_ID,
      buildTestUser({ id: DOCENTE_ID, email: 'doc@escuelaing.edu.co', affiliation: 'PERSONAL', capabilities: [] }),
    );
    usersRepo.users.set(
      PUBLISHER_ID,
      buildTestUser({
        id: PUBLISHER_ID,
        email: 'pub@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['PUBLICADOR'],
      }),
    );
    usersRepo.users.set(
      APPROVER_ID,
      buildTestUser({
        id: APPROVER_ID,
        email: 'app@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['APROBADOR'],
      }),
    );
    usersRepo.users.set(
      PURE_ADMIN_ID,
      buildTestUser({
        id: PURE_ADMIN_ID,
        email: 'adm@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['ADMINISTRADOR'],
      }),
    );
    usersRepo.users.set(
      BOTH_ID,
      buildTestUser({
        id: BOTH_ID,
        email: 'both@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['APROBADOR', 'ADMINISTRADOR'],
      }),
    );

    campusRepo = new InMemoryCampusRepository();
    campusRepo.buildings.set(BUILDING_ID, buildBuilding({ id: BUILDING_ID, code: 'BLQ-SEC' }));

    const auditRepo: IAuditRepository = {
      findPaginated: async () => ({
        items: [],
        total: 0,
        page: 1,
        limit: 20,
        totalPages: 1,
      }),
    };

    const analyticsRepo: IAnalyticsRepository = {
      getDashboardAggregates: async () => ({
        totalPublishedEvents: 0,
        totalRegistrations: 0,
        totalAttendeesCheckedIn: 0,
        averageCapacityOccupancy: 0,
        eventsByCategory: [],
        attendanceByFaculty: [],
      }),
    };

    const usersUnitOfWork = createPrismaUnitOfWork({ $transaction: async (fn) => fn({}) });
    const usersLifecyclePort: INotificationUserLifecyclePort = {
      scrubAndDeleteUserNotificationsInTx: async () => undefined,
      findUserNotificationsForExport: async (userId) =>
        usersRepo.notifications.filter((n) => n.userId === userId),
    };
    const usersService = new UsersServiceImpl(
      usersRepo,
      new MockPasswordHasher(),
      {
        info() {},
        warn() {},
        error() {},
      },
      {
        unitOfWork: usersUnitOfWork,
        notificationLifecyclePort: usersLifecyclePort,
      },
    );

    app = await buildApp(config, () => ({
      modules: [
        analyticsHttpModule({ analyticsService: new AnalyticsServiceImpl(analyticsRepo) }),
        auditHttpModule({ auditService: new AuditServiceImpl(auditRepo) }),
        campusHttpModule({ campusService: new CampusServiceImpl(campusRepo), campusMapper: new CampusMapper() }),
        usersHttpModule({ usersService }),
        adminPermissionsHttpModule({ usersService }),
        moderationHttpModule({ moderationService: new ModerationServiceImpl(new InMemoryModerationRepository()) }),
      ],
      verifyActorSession: (userId) => usersRepo.findSessionStateById(userId),
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  it('prevents vertical privilege escalation even when JWT claim spoofs role ADMIN and separates APROBADOR from ADMINISTRADOR', async () => {
    // Even with forged JWT claims, verifyActorSession prevails (fail-closed against privilege escalation).
    const forgedAdminHeader = { authorization: jwtFor(DOCENTE_ID, 'ADMIN', ['ADMINISTRADOR']) };
    const studentHeader = { authorization: jwtFor(STUDENT_ID) };
    const publisherHeader = { authorization: jwtFor(PUBLISHER_ID) };
    const approverHeader = { authorization: jwtFor(APPROVER_ID) };
    const pureAdminHeader = { authorization: jwtFor(PURE_ADMIN_ID) };

    for (const headers of [forgedAdminHeader, studentHeader, publisherHeader]) {
      expect((await app.inject({ method: 'GET', url: '/api/v1/analytics/dashboard', headers })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: '/api/v1/admin/audit-logs', headers })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: '/api/v1/users/admin', headers })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: `/api/v1/users/admin/${STUDENT_ID}`, headers })).statusCode).toBe(
        403,
      );
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/v1/campus/admin/buildings/${BUILDING_ID}`,
            headers,
            payload: { name: 'Escalada' },
          })
        ).statusCode,
      ).toBe(403);
    }

    // APROBADOR can read analytics and moderation, but receives 403 across all ADMINISTRADOR scope.
    expect((await app.inject({ method: 'GET', url: '/api/v1/analytics/dashboard', headers: approverHeader })).statusCode).toBe(
      200,
    );
    expect((await app.inject({ method: 'GET', url: '/api/v1/moderation/summary', headers: approverHeader })).statusCode).toBe(
      200,
    );
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/audit-logs', headers: approverHeader })).statusCode).toBe(
      403,
    );
    expect((await app.inject({ method: 'GET', url: '/api/v1/users/admin', headers: approverHeader })).statusCode).toBe(
      403,
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/campus/admin/buildings',
          headers: approverHeader,
          payload: { code: 'BLQ-FORB', name: 'Bloque Prohibido', floorsCount: 1 },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/v1/admin/users/${STUDENT_ID}/permissions`,
          headers: approverHeader,
          payload: { permissions: ['ADMINISTRADOR'] },
        })
      ).statusCode,
    ).toBe(403);

    // Pure ADMINISTRADOR accesses analytics, audit, campus/admin, and users/admin, but NOT moderation (403).
    expect((await app.inject({ method: 'GET', url: '/api/v1/analytics/dashboard', headers: pureAdminHeader })).statusCode).toBe(
      200,
    );
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/audit-logs', headers: pureAdminHeader })).statusCode).toBe(
      200,
    );
    expect((await app.inject({ method: 'GET', url: '/api/v1/users/admin', headers: pureAdminHeader })).statusCode).toBe(
      200,
    );
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/v1/campus/admin/buildings/${BUILDING_ID}`,
          headers: pureAdminHeader,
          payload: { name: 'Edificio Oficial' },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/moderation/summary',
          headers: pureAdminHeader,
        })
      ).statusCode,
    ).toBe(403);

    // ARCO protection and Section 3.3 exception (PR-1.6): DELETE /users/me removed (404), GET /users/me/data anti-IDOR, and admin routes restricted to ADMINISTRADOR.
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/users/me', headers: studentHeader })).statusCode).toBe(
      404,
    );
    const selfExportIdorAttempt = await app.inject({
      method: 'GET',
      url: `/api/v1/users/me/data?userId=${PURE_ADMIN_ID}`,
      headers: studentHeader,
    });
    expect(selfExportIdorAttempt.statusCode).toBe(200);
    expect(selfExportIdorAttempt.headers['deprecation']).toBe('true');
    expect(selfExportIdorAttempt.json().user.id).toBe(STUDENT_ID);

    for (const deniedHeaders of [forgedAdminHeader, studentHeader, publisherHeader, approverHeader]) {
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/admin/users/${STUDENT_ID}/data-export`,
            headers: deniedHeaders,
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/api/v1/admin/users/${STUDENT_ID}/anonymize`,
            headers: deniedHeaders,
            payload: {
              requestReference: 'RAD-SEC-1',
              reason: 'Intento no autorizado de anonimización.',
            },
          })
        ).statusCode,
      ).toBe(403);
    }

    const adminExportRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/users/${STUDENT_ID}/data-export`,
      headers: pureAdminHeader,
    });
    expect(adminExportRes.statusCode).toBe(200);

    const adminAnonRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/users/${STUDENT_ID}/anonymize`,
      headers: pureAdminHeader,
      payload: {
        requestReference: 'RAD-SEC-2',
        reason: 'Solicitud verificada en prueba de seguridad.',
      },
    });
    expect(adminAnonRes.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/users/me', headers: studentHeader })).statusCode).toBe(401);
  });

  it('immediately revokes (CI-08) analytics and admin access upon removing critical capabilities', async () => {
    const adminHeader = { authorization: jwtFor(PURE_ADMIN_ID) };
    const approverTokenBefore = jwtFor(APPROVER_ID);
    const bothTokenBefore = jwtFor(BOTH_ID);

    // Removing APROBADOR revokes session immediately on /analytics/dashboard -> 401
    const revokeApp = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/users/${APPROVER_ID}/permissions`,
      headers: adminHeader,
      payload: { permissions: [] },
    });
    expect(revokeApp.statusCode).toBe(200);
    expect(revokeApp.json().sessionsRevoked).toBe(true);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/dashboard',
          headers: { authorization: approverTokenBefore },
        })
      ).statusCode,
    ).toBe(401);

    // Removing ADMINISTRADOR revokes session immediately on audit, campus/admin, and users/admin -> 401
    const revokeBoth = await app.inject({
      method: 'PUT',
      url: `/api/v1/admin/users/${BOTH_ID}/permissions`,
      headers: adminHeader,
      payload: { permissions: ['APROBADOR'] },
    });
    expect(revokeBoth.statusCode).toBe(200);
    expect(revokeBoth.json().sessionsRevoked).toBe(true);

    for (const url of ['/api/v1/admin/audit-logs', '/api/v1/users/admin']) {
      expect(
        (await app.inject({ method: 'GET', url, headers: { authorization: bothTokenBefore } })).statusCode,
      ).toBe(401);
    }
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/v1/campus/admin/buildings/${BUILDING_ID}`,
          headers: { authorization: bothTokenBefore },
          payload: { name: 'Revocado' },
        })
      ).statusCode,
    ).toBe(401);
  });
});

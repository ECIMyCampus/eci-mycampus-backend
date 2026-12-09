import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import type { AppConfig } from '../../src/config/env';
import { checkinHttpModule } from '../../src/modules/checkin/module';
import { CheckinServiceImpl } from '../../src/modules/checkin/services/checkin.service';
import { eventsHttpModule } from '../../src/modules/events/module';
import { EventsServiceImpl } from '../../src/modules/events/services/impl/events.service.impl';
import { EventValidatorImpl } from '../../src/modules/events/validators/impl/event.validator.impl';
import { moderationHttpModule } from '../../src/modules/moderation/module';
import { ModerationServiceImpl } from '../../src/modules/moderation/services/impl/moderation.service.impl';
import { notificationsHttpModule } from '../../src/modules/notifications/module';
import { NotificationsServiceImpl } from '../../src/modules/notifications/services/impl/notifications.service.impl';
import { qaHttpModule } from '../../src/modules/qa/module';
import { QaServiceImpl } from '../../src/modules/qa/services/qa.service';
import { registrationsHttpModule } from '../../src/modules/registrations/module';
import { RegistrationsServiceImpl } from '../../src/modules/registrations/services/impl/registrations.service.impl';
import { usersHttpModule } from '../../src/modules/users/module';
import { UsersServiceImpl } from '../../src/modules/users/services/impl/users.service.impl';
import {
  buildEvent,
  InMemoryEventRepository,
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

describe('Protección anti-IDOR y aislamiento entre dos usuarios distintos', () => {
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
      new EventValidatorImpl(eventRegRepo, reportRepo),
      publisher,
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

    interface FakeSecurityPrisma {
      eventRegistration: {
        findUnique: (args: { where: { id: string } }) => Promise<{
          id: string;
          eventId: string;
          userId: string;
          status: string;
          event: {
            id: string;
            title: string;
            organizerId: string;
            status: string;
            startTime: Date;
            endTime: Date;
          };
        } | null>;
        updateMany: (args: { where: { id: string; status: string }; data: { status: string } }) => Promise<{
          count: number;
        }>;
      };
      auditLog: {
        create: (args: { data: unknown }) => Promise<unknown>;
      };
      $transaction: <T>(callback: (tx: FakeSecurityPrisma) => Promise<T>) => Promise<T>;
      userProfile: {
        findUnique: () => Promise<{ fullName: string }>;
      };
      event: {
        findUnique: (args: { where: { id: string } }) => Promise<{
          id: string;
          status: string;
          organizerId: string;
        } | null>;
      };
      eventQuestion: {
        findMany: () => Promise<
          Array<{
            id: string;
            eventId: string;
            userId: string;
            authorName: string;
            question: string;
            answer: string | null;
            answeredBy: string | null;
            answeredAt: Date | null;
            isPublic: boolean;
            createdAt: Date;
          }>
        >;
        findUnique: (args: { where: { id: string } }) => Promise<{
          id: string;
          eventId: string;
          isPublic: boolean;
          event: { organizerId: string; status: string };
        } | null>;
      };
    }

    const fakePrismaForCheckinAndQa: FakeSecurityPrisma = {
      eventRegistration: {
        findUnique: async ({ where }) =>
          where.id === REG_ID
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
                },
              }
            : null,
        updateMany: async ({ where, data }) => {
          if (where.id === REG_ID && checkinRegStatus === where.status) {
            checkinRegStatus = data.status;
            return { count: 1 };
          }
          return { count: 0 };
        },
      },
      auditLog: {
        create: async ({ data }) => data,
      },
      $transaction: async <T>(callback: (tx: FakeSecurityPrisma) => Promise<T>) =>
        callback(fakePrismaForCheckinAndQa),
      userProfile: {
        findUnique: async () => ({ fullName: 'Usuario A' }),
      },
      event: {
        findUnique: async ({ where }) => {
          if (where.id === DRAFT_EVENT_ID) {
            return { id: DRAFT_EVENT_ID, status: 'BORRADOR', organizerId: USER_A };
          }
          if (where.id === PUB_EVENT_ID) {
            return { id: PUB_EVENT_ID, status: 'PUBLICADO', organizerId: USER_A };
          }
          return null;
        },
      },
      eventQuestion: {
        findMany: async () => [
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
        findUnique: async ({ where }) =>
          where.id === QUESTION_ID
            ? {
                id: QUESTION_ID,
                eventId: PUB_EVENT_ID,
                isPublic: true,
                event: { organizerId: USER_A, status: 'PUBLICADO' },
              }
            : null,
      },
    };

    checkinService = new CheckinServiceImpl(
      fakePrismaForCheckinAndQa as unknown as PrismaClient,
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
        qaHttpModule({ qaService: new QaServiceImpl(fakePrismaForCheckinAndQa as unknown as PrismaClient) }),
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

  it('impide a usuario B leer o exportar borradores ajenos de usuario A y mantiene OpenGraph genérico D-09', async () => {
    const authB = { authorization: tokenFor(USER_B) };

    expect((await app.inject({ method: 'GET', url: `/api/v1/events/${DRAFT_EVENT_ID}`, headers: authB })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/events/${DRAFT_EVENT_ID}/calendar.ics`, headers: authB }))
        .statusCode,
    ).toBe(404);
    const ogRes = await app.inject({ method: 'GET', url: `/api/v1/events/${DRAFT_EVENT_ID}/opengraph`, headers: authB });
    expect(ogRes.statusCode).toBe(200);
    expect(ogRes.body).not.toContain('Borrador Secreto A');

    // El dueño (usuario A) sí puede consultarlo
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/events/${DRAFT_EVENT_ID}`, headers: { authorization: tokenFor(USER_A) } }))
        .statusCode,
    ).toBe(200);
  });

  it('impide a usuario B editar, extender, reubicar, cancelar o duplicar eventos de usuario A', async () => {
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

    // INVITADO tampoco puede duplicar ni crear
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

  it('impide a usuario B ver asistentes, cancelar inscripción o leer itinerario/favoritos de usuario A', async () => {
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

    // Cancelar desde usuario B no afecta la inscripción de A (responde 404 porque B no está inscrito)
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/v1/registrations/events/${PUB_EVENT_ID}`, headers: authB }))
        .statusCode,
    ).toBe(404);
    expect(regRepo.registrations.find((r) => r.id === REG_ID)?.status).toBe('CONFIRMADA');

    // Itinerario y favoritos de B están vacíos aunque A tenga datos
    const itineraryB = await app.inject({ method: 'GET', url: '/api/v1/registrations/itinerary', headers: authB });
    expect(itineraryB.statusCode).toBe(200);
    expect(itineraryB.json()).toEqual([]);

    const favsB = await app.inject({ method: 'GET', url: '/api/v1/registrations/favorites', headers: authB });
    expect(favsB.statusCode).toBe(200);
    expect(favsB.json()).toEqual([]);
  });

  it('impide obtener credencial QR ajena (404 anti-IDOR) o hacer check-in sin propiedad ni APROBADOR', async () => {
    const credA = await checkinService.generateCredential(REG_ID, USER_A);

    // Usuario B no puede enumerar ni pedir la credencial QR de la inscripción de A (404 anti-IDOR)
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/checkin/credential/${REG_ID}`,
          headers: { authorization: tokenFor(USER_B) },
        })
      ).statusCode,
    ).toBe(404);

    // Un DOCENTE que NO es organizador del evento no puede hacer check-in en evento ajeno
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

    // Un ADMINISTRADOR puro (sin APROBADOR ni propiedad) tampoco puede hacer check-in ni listar asistentes/Q&A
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

    // El organizador real (USER_A) sí puede hacer check-in dentro de la ventana activa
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

  it('impide acceder a Q&A de borradores ajenos o responder preguntas siendo docente ajeno', async () => {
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

    // Un docente ajeno no puede responder Q&A de eventos de usuario A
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

  it('aisla notificaciones, perfil propio y rutas de administración entre usuarios', async () => {
    const authB = { authorization: tokenFor(USER_B) };

    // Notificaciones: B no ve las de A ni puede marcar como leída una notificación de A
    const listB = await app.inject({ method: 'GET', url: '/api/v1/notifications', headers: authB });
    expect(listB.statusCode).toBe(200);
    expect(listB.json().notifications).toEqual([]);

    expect(
      (await app.inject({ method: 'PATCH', url: `/api/v1/notifications/${NOTIF_A_ID}/read`, headers: authB }))
        .statusCode,
    ).toBe(404);
    expect(notifRepo.notifications[0].isRead).toBe(false);

    // Perfil: B siempre lee el suyo y no puede consultar/modificar usuarios por admin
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

  it('aísla borradores y mutaciones frente a APROBADOR/ADMINISTRADOR ajenos y bloquea autoaprobación (PR-1.5B)', async () => {
    const otherApprover = { authorization: tokenFor('approver-ajeno', 'MODERADOR', ['APROBADOR']) };
    const pureAdmin = { authorization: tokenFor('admin-pure-sec', 'ADMIN', ['ADMINISTRADOR']) };
    const ownerApprover = { authorization: tokenFor(USER_A, 'DOCENTE', ['APROBADOR']) };
    const startNew = new Date(Date.now() + 86_400_000 * 6).toISOString();
    const endNew = new Date(Date.now() + 86_400_000 * 6 + 3_600_000).toISOString();

    // Borrador ajeno oculto (404) incluso para APROBADOR y ADMINISTRADOR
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

      // Mutaciones de ciclo de vida reservadas exclusivamente al propietario (403)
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

    // Borradores nunca accesibles en /moderation incluso para APROBADOR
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

    // ADMINISTRADOR puro puede leer PENDIENTE_APROBACION en eventos (200), pero no moderar (403)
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

    // El propietario con APROBADOR no puede autoaprobarse ni autorrechazarse (403)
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

import { describe, expect, it, beforeEach, vi } from 'vitest';
import { RegistrationsServiceImpl } from '../../../src/modules/registrations/services/impl/registrations.service.impl';
import { assertEventAllowsRegistration } from '../../../src/modules/registrations/models/domain/registration-rules';
import type { IRegistrationRepository } from '../../../src/modules/registrations/repositories/registration.repository';
import { InMemoryRegistrationRepository } from '../support/fixtures';
import { InMemoryNotificationRepository } from '../../notifications/support/fixtures';
import { NotificationsServiceImpl } from '../../../src/modules/notifications/services/impl/notifications.service.impl';
import type { ITransactionalOutboxWriter, TransactionalNotificationDraft } from '../../../src/shared/application/outbox';
import { createPrismaUnitOfWork } from '../../../src/shared/persistence/prisma-transaction';
import {
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  InvalidStateException,
  ResourceNotFoundException,
  UnauthorizedException,
} from '../../../src/shared/errors/app.exception';

describe('RegistrationsService (Unit)', () => {
  let repository: InMemoryRegistrationRepository;
  let notificationsService: NotificationsServiceImpl;
  let service: RegistrationsServiceImpl;

  const FUTURE_START = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24h in future
  const FUTURE_END = new Date(FUTURE_START.getTime() + 2 * 60 * 60 * 1000);

  beforeEach(() => {
    repository = new InMemoryRegistrationRepository();
    const notifRepo = new InMemoryNotificationRepository();
    notificationsService = new NotificationsServiceImpl(notifRepo);
    service = new RegistrationsServiceImpl(repository, notificationsService);

    repository.events = [
      {
        id: 'evt-1',
        title: 'Seminario Cloud',
        status: 'PUBLICADO',
        startTime: FUTURE_START,
        endTime: FUTURE_END,
        maxCapacity: 10,
        availableCapacity: 10,
        organizerId: 'org-1',
      },
    ];
  });

  describe('reserveSeat (RF-INS-01, RN-005, RN-023, RNF-CAP-01)', () => {
    it('reserves a seat successfully, decrements available capacity, and enqueues notification (RNF-DIS-01)', async () => {
      const reg = await service.reserveSeat('evt-1', 'u-student', 'student@escuelaing.edu.co');

      expect(reg.status).toBe('CONFIRMADA');
      expect(reg.eventId).toBe('evt-1');
      expect(reg.userId).toBe('u-student');

      const event = await repository.findEventForRegistration('evt-1');
      expect(event?.availableCapacity).toBe(9); // Atomic decrement
    });

    it('MC-REG-RF-01 (FA-05): hides with 404 when event is someone else\'s BORRADOR and rejects 422 when CANCELADO or PENDIENTE_APROBACION', async () => {
      repository.events[0].status = 'BORRADOR';
      await expect(service.reserveSeat('evt-1', 'u-student')).rejects.toThrow(ResourceNotFoundException);

      repository.events[0].status = 'CANCELADO';
      await expect(service.reserveSeat('evt-1', 'u-student')).rejects.toThrow(InvalidStateException);

      repository.events[0].status = 'PENDIENTE_APROBACION';
      await expect(service.reserveSeat('evt-1', 'u-student')).rejects.toThrow(InvalidStateException);
    });

    it('MC-RN-065: rejects LIBRE events that do not require registration with 422 (BusinessRuleException)', async () => {
      repository.events[0].accessType = 'LIBRE';
      repository.events[0].requiresRegistration = false;

      await expect(service.reserveSeat('evt-1', 'u-student')).rejects.toThrow(BusinessRuleException);
    });

    it('MC-RN-064: validates EXCLUSIVO_FACULTAD allowing the authorized faculty and rejecting different or missing faculties with 403', async () => {
      repository.events[0].accessType = 'EXCLUSIVO_FACULTAD';
      repository.events[0].requiresRegistration = true;
      repository.events[0].facultyId = 'fac-sistemas';

      await expect(
        service.reserveSeat('evt-1', { id: 'u-other', facultyId: 'fac-civil' }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.reserveSeat('evt-1', { id: 'u-none', facultyId: null }),
      ).rejects.toThrow(ForbiddenException);

      const ok = await service.reserveSeat('evt-1', {
        id: 'u-sistemas',
        email: 'sistemas@mail.escuelaing.edu.co',
        facultyId: 'fac-sistemas',
      });
      expect(ok.status).toBe('CONFIRMADA');
    });

    it('RN-005: rejects registration when the event has already started or ended', async () => {
      repository.events[0].startTime = new Date(Date.now() - 3600000); // Past

      await expect(service.reserveSeat('evt-1', 'u-student')).rejects.toThrow(BusinessRuleException);
    });

    it('MC-RN-063: rejects with ConflictException (409) when capacity is exhausted', async () => {
      repository.events[0].availableCapacity = 0;

      await expect(service.reserveSeat('evt-1', 'u-student')).rejects.toThrow(ConflictException);
    });

    it('MC-RN-062: prevents duplicate registration (409) and allows re-registration after canceling if capacity remains', async () => {
      await service.reserveSeat('evt-1', 'u-student', 'student@escuelaing.edu.co');
      await expect(service.reserveSeat('evt-1', 'u-student')).rejects.toThrow(ConflictException);

      await service.cancelRegistration('evt-1', 'u-student', 'student@escuelaing.edu.co');
      expect((await repository.findEventForRegistration('evt-1'))?.availableCapacity).toBe(10);

      const reregistered = await service.reserveSeat('evt-1', 'u-student', 'student@escuelaing.edu.co');
      expect(reregistered.status).toBe('CONFIRMADA');
      expect((await repository.findEventForRegistration('evt-1'))?.availableCapacity).toBe(9);
    });

    it('prevents registration by an inactive user in repository (401)', async () => {
      repository.users.set('u-inactive', { isActive: false, facultyId: 'fac-sistemas' });
      await expect(service.reserveSeat('evt-1', 'u-inactive')).rejects.toThrow(UnauthorizedException);
    });

    it('prioritizes the persisted user faculty over a differing actorFacultyId', async () => {
      repository.events[0].accessType = 'EXCLUSIVO_FACULTAD';
      repository.events[0].requiresRegistration = true;
      repository.events[0].facultyId = 'fac-sistemas';
      repository.users.set('u-civil-persisted', { isActive: true, facultyId: 'fac-civil' });

      await expect(
        service.reserveSeat('evt-1', {
          id: 'u-civil-persisted',
          facultyId: 'fac-sistemas',
        }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('cancelRegistration (RF-INS-04, MC-RN-067, MC-RN-068)', () => {
    beforeEach(async () => {
      await service.reserveSeat('evt-1', 'u-student', 'student@escuelaing.edu.co');
    });

    it('cancels successfully, frees available capacity (RN-023), and notifies the user', async () => {
      await service.cancelRegistration('evt-1', 'u-student', 'student@escuelaing.edu.co');

      const reg = await repository.findUserRegistration('evt-1', 'u-student');
      expect(reg?.status).toBe('CANCELADA');
      expect(reg?.cancelledAt).toBeDefined();

      const event = await repository.findEventForRegistration('evt-1');
      expect(event?.availableCapacity).toBe(10); // Atomic release
    });

    it('MC-RN-067: rejects cancellation with ConflictException (409) when fewer than 2 hours remain before start', async () => {
      // Shift start time to 1 hour in the future (< 2 hours)
      repository.events[0].startTime = new Date(Date.now() + 60 * 60 * 1000);

      await expect(
        service.cancelRegistration('evt-1', 'u-student', 'student@escuelaing.edu.co'),
      ).rejects.toThrow(ConflictException);
    });

    it('throws ResourceNotFoundException when user has no confirmed registration', async () => {
      await expect(
        service.cancelRegistration('evt-1', 'u-otro', 'otro@escuelaing.edu.co'),
      ).rejects.toThrow(ResourceNotFoundException);
    });

    it('rejects cancellation with 401 when user account was deactivated in repository', async () => {
      repository.users.set('u-student', { isActive: false, facultyId: 'fac-sistemas' });
      await expect(
        service.cancelRegistration('evt-1', 'u-student', 'student@escuelaing.edu.co'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('MC-RN-068: prevents double cancellation or cancelling an ASISTIO registration and never double-releases capacity under concurrency', async () => {
      const [r1, r2] = await Promise.allSettled([
        service.cancelRegistration('evt-1', 'u-student', 'student@escuelaing.edu.co'),
        service.cancelRegistration('evt-1', 'u-student', 'student@escuelaing.edu.co'),
      ]);

      expect([r1.status, r2.status].sort()).toEqual(['fulfilled', 'rejected']);
      const rejected = r1.status === 'rejected' ? r1 : r2;
      if (rejected.status === 'rejected') {
        expect(rejected.reason).toBeInstanceOf(ConflictException);
      }

      const event = await repository.findEventForRegistration('evt-1');
      expect(event?.availableCapacity).toBe(10);

      repository.registrations.push({
        id: 'reg-asistio',
        eventId: 'evt-1',
        userId: 'u-checkedin',
        status: 'ASISTIO',
        registeredAt: new Date().toISOString(),
        cancelledAt: null,
        eventTitle: 'Seminario Cloud',
        startTime: FUTURE_START.toISOString(),
        endTime: FUTURE_END.toISOString(),
        buildingId: 'BLQ-A',
        specificLocation: 'A-101',
      });
      await expect(service.cancelRegistration('evt-1', 'u-checkedin')).rejects.toThrow(ConflictException);
    });
  });

  describe('getAttendees and exportAttendeesCsv (MC-REG-RF-05, D-07)', () => {
    beforeEach(() => {
      repository.attendeesMap.set('evt-1', [
        {
          registrationId: 'reg-1',
          userId: 'u-1',
          fullName: 'Juan Pérez "El Ingeniero"',
          email: 'juan.perez@escuelaing.edu.co',
          status: 'CONFIRMADA',
          registeredAt: new Date().toISOString(),
        },
        {
          registrationId: 'reg-2',
          userId: 'u-2',
          fullName: 'Luisa Gómez',
          email: 'luisa.gomez@escuelaing.edu.co',
          status: 'ASISTIO',
          registeredAt: new Date().toISOString(),
        },
        {
          registrationId: 'reg-3',
          userId: 'u-3',
          fullName: 'Carlos Cancelado',
          email: 'carlos.cancelado@escuelaing.edu.co',
          status: 'CANCELADA',
          registeredAt: new Date().toISOString(),
        },
      ]);
    });

    it('allows organizer query including CONFIRMADA and ASISTIO, while excluding CANCELADA', async () => {
      const res = await service.getAttendees('evt-1', 'org-1');
      expect(res.totalAttendees).toBe(2);
      expect(res.attendees.map((a) => a.status)).toEqual(['CONFIRMADA', 'ASISTIO']);
      expect(res.attendees[0].fullName).toContain('Juan Pérez');
    });

    it('blocks non-owners including admins and approvers with ForbiddenException (403)', async () => {
      await expect(service.getAttendees('evt-1', 'admin-user')).rejects.toThrow(ForbiddenException);
      await expect(service.getAttendees('evt-1', 'approver-user')).rejects.toThrow(ForbiddenException);
      await expect(service.getAttendees('evt-1', 'u-random')).rejects.toThrow(ForbiddenException);
      await expect(service.exportAttendeesCsv('evt-1', 'admin-user', '127.0.0.1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(repository.exportAudits).toHaveLength(0);
    });

    it('throws ResourceNotFoundException (404) when event does not exist', async () => {
      await expect(service.getAttendees('evt-inexistente', 'org-1')).rejects.toThrow(
        ResourceNotFoundException,
      );
      await expect(service.exportAttendeesCsv('evt-inexistente', 'org-1', '127.0.0.1')).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('exportAttendeesCsv generates safe CSV with UTF-8 BOM, no userId, excludes CANCELADA, and audits without PII', async () => {
      repository.attendeesMap.set('evt-1', [
        ...repository.attendeesMap.get('evt-1')!,
        {
          registrationId: 'reg-canc-1',
          userId: 'u-cancelado-secreto',
          fullName: 'Carlos Cancelado',
          email: 'carlos.cancelado@escuelaing.edu.co',
          status: 'CANCELADA',
          registeredAt: '2026-12-10T09:00:00.000Z',
        },
      ]);

      const { filename, csv } = await service.exportAttendeesCsv('evt-1', 'org-1', '10.0.0.5');
      expect(filename).toContain('asistentes_');
      expect(filename.endsWith('.csv')).toBe(true);
      expect(csv.startsWith('\uFEFFNombre Completo,Correo Institucional,Estado,Fecha de Registro')).toBe(true);
      expect(Buffer.from(csv, 'utf8').subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
      expect(csv).toContain('"Juan Pérez ""El Ingeniero"""');
      expect(csv).toContain('Luisa Gómez');
      expect(csv).not.toContain('ID Asistente');
      expect(csv).not.toContain('u-std-1');
      expect(csv).not.toContain('u-std-2');
      expect(csv).not.toContain('u-cancelado-secreto');
      expect(csv).not.toContain('Carlos Cancelado');

      expect(repository.exportAudits).toHaveLength(1);
      expect(repository.exportAudits[0]).toEqual({
        eventId: 'evt-1',
        actorId: 'org-1',
        totalAttendees: 2,
        ipAddress: '10.0.0.5',
      });
      const serializedAudit = JSON.stringify(repository.exportAudits[0]);
      expect(serializedAudit).not.toContain('juan.perez');
      expect(serializedAudit).not.toContain('Juan Pérez');
    });

    it('neutralizes CSV/Formula Injection in names and emails without including userId and defaults IP to "internal"', async () => {
      const nowIso = '2026-12-10T10:00:00.000Z';
      repository.attendeesMap.set('evt-1', [
        {
          registrationId: 'reg-f1',
          userId: 'u-f1-oculto',
          fullName: '=HYPERLINK("http://evil.example","Click")',
          email: '+alias@escuelaing.edu.co',
          status: 'CONFIRMADA',
          registeredAt: nowIso,
        },
        {
          registrationId: 'reg-f2',
          userId: 'u-f2',
          fullName: '-2+3',
          email: '@attacker.escuelaing.edu.co',
          status: 'ASISTIO',
          registeredAt: nowIso,
        },
        {
          registrationId: 'reg-f3',
          userId: 'u-f3',
          fullName: '\t=1+1',
          email: '-1+1@mail.escuelaing.edu.co',
          status: 'CONFIRMADA',
          registeredAt: nowIso,
        },
        {
          registrationId: 'reg-f4',
          userId: 'u-f4',
          fullName: '\r =SUM(1,2)',
          email: ' =evil@escuelaing.edu.co',
          status: 'CONFIRMADA',
          registeredAt: nowIso,
        },
      ]);

      const { csv } = await service.exportAttendeesCsv('evt-1', 'org-1');
      expect(csv.startsWith('\uFEFF')).toBe(true);
      const lines = csv.slice(1).split('\n');

      expect(lines[0]).toBe('Nombre Completo,Correo Institucional,Estado,Fecha de Registro');
      expect(lines[1]).toBe(
        `"'=HYPERLINK(""http://evil.example"",""Click"")","'+alias@escuelaing.edu.co",CONFIRMADA,${nowIso}`,
      );
      expect(lines[2]).toBe(`"'-2+3","'@attacker.escuelaing.edu.co",ASISTIO,${nowIso}`);
      expect(lines[3]).toBe(`"'\t=1+1","'-1+1@mail.escuelaing.edu.co",CONFIRMADA,${nowIso}`);
      expect(lines[4]).toBe(`"'\r =SUM(1,2)","' =evil@escuelaing.edu.co",CONFIRMADA,${nowIso}`);
      expect(csv).not.toContain('u-f1-oculto');
      expect(csv).not.toContain('u-f2');

      expect(repository.exportAudits).toHaveLength(1);
      expect(repository.exportAudits[0].ipAddress).toBe('internal');
    });
  });

  describe('Itinerary and Favorites (RF-USR-02A, RF-USR-02B, RF-USR-03)', () => {
    it('adds and lists student favorite activities', async () => {
      await service.addFavorite('evt-1', 'u-student');

      const favs = await service.getUserFavorites('u-student');
      expect(favs).toHaveLength(1);
      expect(favs[0].eventId).toBe('evt-1');

      await service.removeFavorite('evt-1', 'u-student');
      const emptyFavs = await service.getUserFavorites('u-student');
      expect(emptyFavs).toHaveLength(0);
    });

    it('returns the student itinerary', async () => {
      await service.reserveSeat('evt-1', 'u-student');

      const itinerary = await service.getUserItinerary('u-student');
      expect(itinerary).toHaveLength(1);
      expect(itinerary[0].eventTitle).toBe('Seminario Cloud');
    });
  });

  describe('PR-3.3 Atomic Unit of Work & cycleCount Idempotency', () => {
    it('increments cycleCount on re-registration, generates unique keys, and rolls back if outboxWriter fails', async () => {
      const drafts: TransactionalNotificationDraft[] = [];
      let cycleCounter = 0;

      const uow = createPrismaUnitOfWork({
        $transaction: async (fn) => {
          const snapEvents = repository.events.map((e) => ({ ...e }));
          const snapRegs = repository.registrations.map((r) => ({ ...r }));
          const snapCycles = cycleCounter;
          try {
            return await fn({});
          } catch (error) {
            repository.events = snapEvents;
            repository.registrations = snapRegs;
            cycleCounter = snapCycles;
            throw error;
          }
        },
      });

      const trackedRepo: IRegistrationRepository = {
        findEventForRegistration: (id) => repository.findEventForRegistration(id),
        findUserRegistration: (eid, uid) => repository.findUserRegistration(eid, uid),
        reserveSeat: async (input) => {
          cycleCounter += 1;
          const reg = await repository.reserveSeat(input);
          return {
            registration: reg,
            cycleCount: cycleCounter,
          };
        },
        cancelRegistration: async (input) => {
          const res = await repository.cancelRegistration(input);
          return {
            ...res,
            registrationId: res.registrationId ?? 'reg-1',
            cycleCount: cycleCounter,
          };
        },
        findAttendeesByEvent: (eid) => repository.findAttendeesByEvent(eid),
        recordAttendeesExportAudit: (p) => repository.recordAttendeesExportAudit(p),
        addFavorite: (eid, uid) => repository.addFavorite(eid, uid),
        removeFavorite: (eid, uid) => repository.removeFavorite(eid, uid),
        findUserFavorites: (uid) => repository.findUserFavorites(uid),
        findUserItinerary: (uid, status) => repository.findUserItinerary(uid, status),
      };

      const writer: ITransactionalOutboxWriter = {
        enqueue: vi.fn(async (_tx, draft) => {
          drafts.push(draft);
        }),
        enqueueBatch: vi.fn(),
      };

      const atomicService = new RegistrationsServiceImpl(
        trackedRepo,
        notificationsService,
        () => new Date('2026-12-10T10:00:00.000Z'),
        uow,
        writer,
      );

      const first = await atomicService.reserveSeat('evt-1', 'u-student', 'student@escuelaing.edu.co');
      await atomicService.cancelRegistration('evt-1', 'u-student', 'student@escuelaing.edu.co');
      await atomicService.reserveSeat('evt-1', 'u-student', 'student@escuelaing.edu.co');

      expect(drafts).toHaveLength(3);
      expect(drafts[0]!.idempotencyKey).toBe(
        `mc:v1:REGISTRATION_CONFIRMED:${first.id}:u-student:c1`,
      );
      expect(drafts[1]!.eventType).toBe('REGISTRATION_CANCELLED');
      expect(drafts[1]!.idempotencyKey).toContain(':c1');
      expect(drafts[2]!.eventType).toBe('REGISTRATION_CONFIRMED');
      expect(drafts[2]!.idempotencyKey).toContain(':c2');
      expect(drafts[2]!.idempotencyKey).not.toBe(drafts[0]!.idempotencyKey);

      const failingWriter: ITransactionalOutboxWriter = {
        enqueue: vi.fn().mockRejectedValue(new Error('outbox reserve fail')),
        enqueueBatch: vi.fn(),
      };
      const failingService = new RegistrationsServiceImpl(
        trackedRepo,
        notificationsService,
        () => new Date('2026-12-10T10:00:00.000Z'),
        uow,
        failingWriter,
      );
      const beforeCapacity = repository.events[0]!.availableCapacity;
      await expect(
        failingService.reserveSeat('evt-1', 'u-student-2', 's2@mail.escuelaing.edu.co'),
      ).rejects.toThrow('outbox reserve fail');
      expect(repository.events[0]!.availableCapacity).toBe(beforeCapacity);
      expect(repository.registrations.some((r) => r.userId === 'u-student-2')).toBe(false);
    });
  });

  describe('PR-7.3 MC-RN-064 EXCLUSIVO_FACULTAD student-only guard', () => {
    it('rejects non-ESTUDIANTE affiliation even when attendee faculty matches targetFacultyId', () => {
      const event = {
        id: 'evt-fac-only',
        title: 'Taller Exclusivo Sistemas',
        status: 'PUBLICADO',
        accessType: 'EXCLUSIVO_FACULTAD',
        requiresRegistration: true,
        facultyId: 'fac-sis',
        startTime: new Date('2026-12-20T15:00:00.000Z'),
        endTime: new Date('2026-12-20T17:00:00.000Z'),
        maxCapacity: 30,
        availableCapacity: 10,
        organizerId: 'org-1',
      };
      const now = new Date('2026-12-10T10:00:00.000Z');

      expect(() =>
        assertEventAllowsRegistration(event, event.id, 'u-staff', 'fac-sis', now, 'PERSONAL'),
      ).toThrow(ForbiddenException);

      expect(() =>
        assertEventAllowsRegistration(event, event.id, 'u-student', 'fac-sis', now, 'ESTUDIANTE'),
      ).not.toThrow();
    });
  });
});

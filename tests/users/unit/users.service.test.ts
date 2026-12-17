import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildContainer } from '../../../src/container';
import type { IBackgroundJobLockRepository } from '../../../src/modules/notifications/repositories/background-job-lock.repository';
import { PeriodicJobRunnerService } from '../../../src/modules/notifications/services/periodic-job-runner.service';
import type { InProcessWorkerScheduler } from '../../../src/modules/notifications/worker/in-process-worker.scheduler';
import type {
  INotificationUserLifecyclePort,
  ITransactionalOutboxWriter,
  TransactionalNotificationDraft,
} from '../../../src/shared/application/outbox';
import type { ImageProcessorPort } from '../../../src/shared/application/image-processor';
import type { IUnitOfWork, TransactionContext } from '../../../src/shared/application/unit-of-work';
import { createPrismaUnitOfWork } from '../../../src/shared/persistence/prisma-transaction';
import sharp from 'sharp';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  LocalAuthDisabledException,
  PayloadTooLargeException,
  ResourceNotFoundException,
  UnauthorizedException,
} from '../../../src/shared/errors/app.exception';
import { SharpImageProcessor } from '../../../src/shared/persistence/storage/sharp-image-processor';
import { createRealImageBuffer, InMemoryBlobStorageAdapter } from '../../helpers/image-fixtures';
import { User, UserProfile } from '../../../src/modules/auth';
import { MicrosoftAuthService } from '../../../src/modules/auth/microsoft/microsoft-auth.service';
import type { IMicrosoftOidcClient } from '../../../src/modules/auth/microsoft/microsoft.types';
import type { IRefreshTokenRepository } from '../../../src/modules/auth/repositories/refresh-token.repository';
import type { IUserRepository } from '../../../src/modules/auth/repositories/user.repository';
import { AuthServiceImpl } from '../../../src/modules/auth/services/impl/auth.service.impl';
import type { IAuthValidator } from '../../../src/modules/auth/validators/auth.validator';
import { UsersServiceImpl } from '../../../src/modules/users/services/impl/users.service.impl';
import type { UsersAdminActor } from '../../../src/modules/users/services/users.service';
import { buildTestUser, InMemoryUserProfileRepository, MockPasswordHasher } from '../support/fixtures';

const adminActor: UsersAdminActor = { id: 'admin-1', permissions: ['ADMINISTRADOR'] };
const otherAdminActor: UsersAdminActor = { id: 'other-admin', permissions: ['ADMINISTRADOR'] };

describe('UsersServiceImpl (RF-USR-01, RF-USR-04, RF-USR-05, RF-ADM-01, RF-ADM-03, RN-022)', () => {
  let repository: InMemoryUserProfileRepository;
  let hasher: MockPasswordHasher;
  let service: UsersServiceImpl;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  beforeEach(() => {
    repository = new InMemoryUserProfileRepository();
    hasher = new MockPasswordHasher();
    service = new UsersServiceImpl(repository, hasher, logger);
  });

  describe('Autogestión de perfil (RF-USR-01, RF-USR-04)', () => {
    it('obtiene el perfil detallado del usuario autenticado', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const profile = await service.getProfile(user.id!);

      expect(profile.id).toBe(user.id);
      expect(profile.fullName).toBe(user.fullName);
      expect(profile.interests).toEqual(['Desarrollo Web', 'Ciberseguridad']);
      expect(profile.useMicrosoftPhoto).toBe(true);
      expect(profile.emailReminders).toBe(true);
    });

    it('actualiza el perfil y temas de afinidad registrando auditoría', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const updated = await service.updateProfile(user.id!, {
        fullName: 'Carlos Actualizado',
        academicProgram: 'Ingeniería Electrónica',
        interests: ['IoT', 'Robótica'],
      });

      expect(updated.fullName).toBe('Carlos Actualizado');
      expect(updated.academicProgram).toBe('Ingeniería Electrónica');
      expect(updated.interests).toEqual(['IoT', 'Robótica']);
      expect(repository.auditLogs.some((l) => l.action === 'USER_PROFILE_UPDATED')).toBe(true);
    });

    it('cambia la contraseña en sesión si la contraseña actual es válida', async () => {
      const user = buildTestUser({ passwordHash: 'hashed_OldPassword123' });
      repository.users.set(user.id!, user);

      await service.changePassword(user.id!, {
        currentPassword: 'OldPassword123',
        newPassword: 'NewSecurePassword456',
      });

      const updated = await repository.findById(user.id!);
      expect(updated?.passwordHash).toBe('hashed_NewSecurePassword456');
      expect(repository.auditLogs.some((l) => l.action === 'USER_PASSWORD_CHANGED')).toBe(true);
    });

    it('rechaza el cambio de contraseña si la clave actual es incorrecta', async () => {
      const user = buildTestUser({ passwordHash: 'hashed_OldPassword123' });
      repository.users.set(user.id!, user);

      await expect(
        service.changePassword(user.id!, {
          currentPassword: 'WrongPassword',
          newPassword: 'NewSecurePassword456',
        }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rechaza cambiar contraseña si la cuenta es de Microsoft (sin passwordHash)', async () => {
      const msUser = buildTestUser({ passwordHash: null, microsoftOid: 'oid-users-1' });
      repository.users.set(msUser.id!, msUser);

      await expect(
        service.changePassword(msUser.id!, {
          currentPassword: 'OldPassword123',
          newPassword: 'NewSecurePassword456',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rechaza cambiar contraseña con LocalAuthDisabledException cuando allowLocalLogin es false', async () => {
      const disabledService = new UsersServiceImpl(repository, hasher, logger, { allowLocalLogin: false });
      const user = buildTestUser({ passwordHash: 'hashed_OldPassword123' });
      repository.users.set(user.id!, user);

      await expect(
        disabledService.changePassword(user.id!, {
          currentPassword: 'OldPassword123',
          newPassword: 'NewSecurePassword456',
        }),
      ).rejects.toThrow(LocalAuthDisabledException);
    });

    it('actualiza el semestre en el perfil y expone versión/fecha de consentimiento', async () => {
      const now = new Date('2026-12-01T12:00:00.000Z');
      const base = buildTestUser();
      repository.users.set(base.id!, base);

      const updated = await service.updateProfile(base.id!, { semester: 8 });
      expect(updated.semester).toBe(8);
      expect(updated.dataConsentVersion).toBeNull();

      const cleared = await service.updateProfile(base.id!, { semester: null });
      expect(cleared.semester).toBeNull();
      expect(now).toBeInstanceOf(Date);
    });

    it('actualiza useMicrosoftPhoto y emailReminders y conserva su valor en actualizaciones parciales', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const disabledBoth = await service.updateProfile(user.id!, {
        useMicrosoftPhoto: false,
        emailReminders: false,
      });
      expect(disabledBoth.useMicrosoftPhoto).toBe(false);
      expect(disabledBoth.emailReminders).toBe(false);

      const partialUpdate = await service.updateProfile(user.id!, {
        semester: 4,
      });
      expect(partialUpdate.semester).toBe(4);
      expect(partialUpdate.useMicrosoftPhoto).toBe(false);
      expect(partialUpdate.emailReminders).toBe(false);
    });
  });

  describe('Derechos Habeas Data ARCO (MC-USR-RF-02, MC-USR-RF-04, §3.3)', () => {
    it('exportUserData (§3.3) exporta solo datos propios seguros y audita DATA_EXPORT_SELF_DEPRECATED', async () => {
      const user = buildTestUser({
        id: 'user-self-export',
        email: 'titular.propio@mail.escuelaing.edu.co',
        passwordHash: 'SecretPasswordHash!',
      });
      repository.users.set(user.id!, user);

      const exported = await service.exportUserData(user.id!, '127.0.0.1');

      expect(exported.user.id).toBe(user.id);
      expect(exported.formatVersion).toBeDefined();
      expect(exported.habeasDataNotice).toContain('Habeas Data');
      expect(JSON.stringify(exported)).not.toContain('SecretPasswordHash!');
      expect(repository.auditLogs.some((l) => l.action === 'DATA_EXPORT_SELF_DEPRECATED')).toBe(true);
    });

    it('exportUserDataByAdmin entrega todos los datos propios sin PII de terceros ni secretos y audita DATA_EXPORT_ADMIN', async () => {
      const organizer = buildTestUser({
        id: 'user-org-export',
        email: 'org.export@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['PUBLICADOR'],
        passwordHash: 'hash_never_exposed',
        profile: new UserProfile({
          fullName: 'Organizador Titular',
          facultyId: 'fac-1',
          academicProgram: 'Ingeniería Civil',
          interests: ['Cultura'],
          avatarUrl: 'https://cdn.example/avatar.webp',
          habeasDataAcceptedAt: new Date('2026-11-01T10:00:00.000Z'),
          dataConsentVersion: '2026-12',
          dataConsentAt: new Date('2026-11-01T10:00:00.000Z'),
        }),
      });
      const thirdPartyAttendee = buildTestUser({
        id: 'third-party-attendee',
        email: 'tercero.inscrito@mail.escuelaing.edu.co',
        profile: new UserProfile({
          fullName: 'Nombre Confidencial Tercero',
          facultyId: null,
          academicProgram: null,
          interests: [],
          avatarUrl: null,
          habeasDataAcceptedAt: new Date(),
        }),
      });
      repository.users.set(organizer.id!, organizer);
      repository.users.set(thirdPartyAttendee.id!, thirdPartyAttendee);

      repository.events.set('evt-org-1', {
        id: 'evt-org-1',
        title: 'Evento Organizado por Titular',
        organizerId: organizer.id!,
        organizerName: 'Organizador Titular',
        status: 'PUBLICADO',
        startTime: new Date('2026-12-20T15:00:00.000Z'),
        endTime: new Date('2026-12-20T17:00:00.000Z'),
        maxCapacity: 50,
        availableCapacity: 48,
      });
      repository.events.set('evt-attended-1', {
        id: 'evt-attended-1',
        title: 'Taller Asistido por Titular',
        organizerId: 'other-org',
        organizerName: 'Otro Org',
        status: 'PUBLICADO',
        startTime: new Date('2026-12-10T10:00:00.000Z'),
        endTime: new Date('2026-12-10T12:00:00.000Z'),
        maxCapacity: 30,
        availableCapacity: 20,
      });

      // Inscrito tercero en evento organizado por el titular (jamás debe filtrarse en su exportación).
      repository.registrations.push(
        {
          id: 'reg-third-party',
          eventId: 'evt-org-1',
          userId: thirdPartyAttendee.id!,
          status: 'CONFIRMADA',
          registeredAt: new Date('2026-12-01T10:00:00.000Z'),
          cancelledAt: null,
        },
        {
          id: 'reg-own-checkin',
          eventId: 'evt-attended-1',
          userId: organizer.id!,
          status: 'ASISTIO',
          registeredAt: new Date('2026-12-01T12:00:00.000Z'),
          cancelledAt: null,
        },
      );
      repository.favorites.push({
        id: 'fav-1',
        eventId: 'evt-attended-1',
        userId: organizer.id!,
        createdAt: new Date('2026-12-02T09:00:00.000Z'),
      });
      repository.questions.push({
        id: 'qa-1',
        eventId: 'evt-attended-1',
        userId: organizer.id!,
        authorName: 'Organizador Titular',
        question: '¿Tiene certificado?',
        answer:
          'Sí, escribe a coordinador.tercero@escuelaing.edu.co, llama al +57 310 555 0199 o (601) 668-3600 (C.C. 1.020.304.050), moderador 99999999-aaaa-4bbb-8ccc-dddddddddddd, visita /events/evt-attended-1?token=secret-url-tok&organizerId=org-secret o revisa org.export@escuelaing.edu.co.',
        answeredAt: new Date('2026-12-03T11:00:00.000Z'),
        isPublic: true,
        createdAt: new Date('2026-12-03T10:00:00.000Z'),
      });
      repository.reports.push(
        {
          id: 'rep-own',
          eventId: 'evt-attended-1',
          reporterUserId: organizer.id!,
          reason: 'INFORMACION_ERRONEA',
          description: 'Fecha desactualizada',
          status: 'RESUELTO',
          resolutionNotes: 'Nota confidencial de moderador Carlos carlos.mod@escuelaing.edu.co',
          createdAt: new Date('2026-12-04T08:00:00.000Z'),
          reviewedAt: new Date('2026-12-04T09:00:00.000Z'),
        },
        {
          id: 'rep-by-third-party',
          eventId: 'evt-org-1',
          reporterUserId: thirdPartyAttendee.id!,
          reason: 'SPAM',
          description: 'Reporte de tercero contra titular',
          status: 'RECIBIDO',
          resolutionNotes: null,
          createdAt: new Date('2026-12-05T08:00:00.000Z'),
          reviewedAt: null,
        },
      );
      repository.notifications.push({
        id: 'not-1',
        userId: organizer.id!,
        title: 'Aviso de moderador mod.oculto@escuelaing.edu.co',
        message: 'Evento mañana; contacto externo soporte.tercero@escuelaing.edu.co o (312) 555-7890',
        type: 'INFO',
        isRead: false,
        readAt: null,
        linkUrl:
          '/users/88888888-aaaa-4bbb-8ccc-dddddddddddd/eventos/evt-attended-1?token=secret-tok&actorId=actor-9&email=mod.oculto@escuelaing.edu.co&tab=qa',
        createdAt: new Date('2026-12-05T10:00:00.000Z'),
      });

      const exported = await service.exportUserDataByAdmin(
        organizer.id!,
        { ticketReference: 'HD-2026-0091' },
        adminActor,
        '10.0.0.5',
      );

      expect(exported.profile.id).toBe(organizer.id);
      expect(exported.profile.email).toBe('org.export@escuelaing.edu.co');
      expect(exported.consent.dataConsentVersion).toBe('2026-12');
      expect(exported.registrations).toHaveLength(1);
      expect(exported.checkins).toHaveLength(1);
      expect(exported.favorites).toHaveLength(1);
      expect(exported.questions).toHaveLength(1);
      expect(exported.questions[0].question).toBe('¿Tiene certificado?');
      expect(exported.questions[0].answer).toBe(
        'Sí, escribe a [correo redactado], llama al [teléfono redactado] o [teléfono redactado] ([documento redactado]), moderador [id redactado], visita /events/evt-attended-1?token=[redactado]&organizerId=[redactado] o revisa org.export@escuelaing.edu.co.',
      );
      expect(exported.reportsCreated).toHaveLength(1);
      expect(exported.reportsCreated[0].id).toBe('rep-own');
      expect(exported.reportsCreated[0].description).toBe('Fecha desactualizada');
      expect(exported.reportsCreated[0].resolutionNotes).toBeNull();
      expect(exported.notifications).toHaveLength(1);
      expect(exported.notifications[0].title).toBe('Aviso de moderador [correo redactado]');
      expect(exported.notifications[0].message).toBe(
        'Evento mañana; contacto externo [correo redactado] o [teléfono redactado]',
      );
      expect(exported.notifications[0].linkUrl).toBe('/users/[id redactado]/eventos/evt-attended-1?tab=qa');

      const serialized = JSON.stringify(exported);
      expect(serialized).not.toContain('tercero.inscrito');
      expect(serialized).not.toContain('Nombre Confidencial Tercero');
      expect(serialized).not.toContain('hash_never_exposed');
      expect(serialized).not.toContain('rep-by-third-party');
      expect(serialized).not.toContain('coordinador.tercero@escuelaing.edu.co');
      expect(serialized).not.toContain('carlos.mod@escuelaing.edu.co');
      expect(serialized).not.toContain('Nota confidencial de moderador');
      expect(serialized).not.toContain('mod.oculto@escuelaing.edu.co');
      expect(serialized).not.toContain('secret-tok');
      expect(serialized).not.toContain('secret-url-tok');
      expect(serialized).not.toContain('310 555 0199');
      expect(serialized).not.toContain('668-3600');
      expect(serialized).not.toContain('1.020.304.050');
      expect(serialized).not.toContain('99999999-aaaa-4bbb-8ccc-dddddddddddd');
      expect(serialized).not.toContain('88888888-aaaa-4bbb-8ccc-dddddddddddd');
      expect(serialized).not.toContain('org-secret');
      expect(serialized).not.toContain('actor-9');
      expect(serialized).not.toContain('555-7890');

      expect(repository.auditLogs).toContainEqual(
        expect.objectContaining({
          actorId: adminActor.id,
          action: 'DATA_EXPORT_ADMIN',
          targetEntity: 'User',
          targetId: organizer.id,
          payload: { ticketReference: 'HD-2026-0091' },
        }),
      );

      await expect(service.exportUserDataByAdmin('missing-id', {}, adminActor)).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('anonymizeUserByAdmin limpia PII, cancela solo inscripciones futuras liberando cupos, transfiere eventos y audita sin PII', async () => {
      const substitute = buildTestUser({
        id: 'pub-substitute',
        email: 'sustituto@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['PUBLICADOR'],
        profile: new UserProfile({
          fullName: 'Docente Sustituto',
          facultyId: 'fac-1',
          academicProgram: null,
          interests: [],
          avatarUrl: null,
          habeasDataAcceptedAt: new Date(),
        }),
      });
      const target = new User({
        id: 'target-user-1',
        email: 'titular.borrar@mail.escuelaing.edu.co',
        passwordHash: 'hash_to_wipe',
        microsoftOid: 'oid-secret-123',
        microsoftTenantId: 'tenant-1',
        isActive: true,
        isEmailVerified: true,
        capabilities: ['PUBLICADOR'],
        affiliation: 'PERSONAL',
        passwordResetToken: 'reset-tok',
        emailVerificationToken: 'verify-tok',
        profile: new UserProfile({
          fullName: 'Titular a Suprimir',
          facultyId: 'fac-2',
          academicProgram: 'Ingeniería Electrónica',
          semester: 6,
          interests: ['Robótica'],
          avatarUrl: 'https://blob.example/avatar.jpg',
          useMicrosoftPhoto: true,
          emailReminders: true,
          isAuthorizedOrganizer: true,
          habeasDataAcceptedAt: new Date('2026-10-01T00:00:00.000Z'),
          dataConsentVersion: '2026-12',
          dataConsentAt: new Date('2026-10-01T00:00:00.000Z'),
        }),
      });
      repository.users.set(substitute.id!, substitute);
      repository.users.set(target.id!, target);

      const nowMs = Date.now();
      repository.events.set('evt-future-owned', {
        id: 'evt-future-owned',
        title: 'Evento Futuro Activo',
        organizerId: target.id!,
        organizerName: 'Titular a Suprimir',
        status: 'PUBLICADO',
        startTime: new Date(nowMs + 86_400_000),
        endTime: new Date(nowMs + 90_000_000),
        maxCapacity: 20,
        availableCapacity: 15,
      });
      repository.events.set('evt-past-owned', {
        id: 'evt-past-owned',
        title: 'Evento Histórico',
        organizerId: target.id!,
        organizerName: 'Titular a Suprimir',
        status: 'ARCHIVADO',
        startTime: new Date(nowMs - 172_800_000),
        endTime: new Date(nowMs - 169_200_000),
        maxCapacity: 40,
        availableCapacity: 10,
      });
      repository.events.set('evt-future-attend', {
        id: 'evt-future-attend',
        title: 'Evento Futuro Inscrito',
        organizerId: 'other-organizer',
        organizerName: 'Otro Organizador',
        status: 'PUBLICADO',
        startTime: new Date(nowMs + 172_800_000),
        endTime: new Date(nowMs + 176_400_000),
        maxCapacity: 10,
        availableCapacity: 4,
      });
      repository.events.set('evt-past-attend', {
        id: 'evt-past-attend',
        title: 'Evento Pasado Asistido',
        organizerId: 'other-organizer',
        organizerName: 'Otro Organizador',
        status: 'ARCHIVADO',
        startTime: new Date(nowMs - 86_400_000),
        endTime: new Date(nowMs - 82_800_000),
        maxCapacity: 10,
        availableCapacity: 2,
      });

      repository.registrations.push(
        {
          id: 'reg-future',
          eventId: 'evt-future-attend',
          userId: target.id!,
          status: 'CONFIRMADA',
          registeredAt: new Date(nowMs - 3_600_000),
          cancelledAt: null,
        },
        {
          id: 'reg-past',
          eventId: 'evt-past-attend',
          userId: target.id!,
          status: 'ASISTIO',
          registeredAt: new Date(nowMs - 100_000_000),
          cancelledAt: null,
        },
      );
      repository.favorites.push({
        id: 'fav-del',
        eventId: 'evt-future-attend',
        userId: target.id!,
        createdAt: new Date(),
      });
      repository.questions.push({
        id: 'q-del',
        eventId: 'evt-future-attend',
        userId: target.id!,
        authorName: 'Titular a Suprimir',
        question: '¿Dónde queda?',
        answer: null,
        answeredAt: null,
        isPublic: true,
        createdAt: new Date(),
      });
      repository.notifications.push({
        id: 'n-del',
        userId: target.id!,
        title: 'Aviso',
        message: 'Mensaje',
        type: 'INFO',
        isRead: false,
        readAt: null,
        linkUrl: null,
        createdAt: new Date(),
      });
      repository.outboxMessages.push({
        id: 'out-pending',
        recipientId: target.id!,
        destination: 'titular.borrar@mail.escuelaing.edu.co',
        subject: 'Recordatorio',
        content: 'Hola Titular a Suprimir',
        payload: { email: 'titular.borrar@mail.escuelaing.edu.co' },
        status: 'PENDIENTE',
        lastError: null,
      });

      const res = await service.anonymizeUserByAdmin(
        target.id!,
        {
          requestReference: 'RAD-2026-0042',
          reason: 'Solicitud formal aprobada por Oficial de Protección de Datos.',
          transferOrganizerToId: substitute.id!,
        },
        adminActor,
        '10.0.0.10',
      );

      expect(res.anonymizedUserId).toBe(target.id);
      expect(res.canceledRegistrationsCount).toBe(1);
      expect(res.handledEventsCount).toBe(1);

      const anonymized = await repository.findById(target.id!);
      expect(anonymized?.isActive).toBe(false);
      expect(anonymized?.isEmailVerified).toBe(false);
      expect(anonymized?.email).toBe(`anonymized_${target.id}@anonymized.invalid`);
      expect(anonymized?.microsoftOid).toBeNull();
      expect(anonymized?.passwordHash).toBeNull();
      expect(anonymized?.passwordResetToken).toBeNull();
      expect(anonymized?.emailVerificationToken).toBeNull();
      expect(anonymized?.capabilities).toEqual([]);
      expect(anonymized?.tokenVersion).toBe(target.tokenVersion + 1);
      expect(anonymized?.fullName).toBe('Usuario Anonimizado');
      expect(anonymized?.facultyId).toBeNull();
      expect(anonymized?.profile?.academicProgram).toBeNull();
      expect(anonymized?.profile?.avatarUrl).toBeNull();
      expect(anonymized?.profile?.useMicrosoftPhoto).toBe(false);

      expect(repository.events.get('evt-future-attend')?.availableCapacity).toBe(5);
      expect(repository.registrations.find((r) => r.id === 'reg-future')?.status).toBe('CANCELADA');
      expect(repository.registrations.find((r) => r.id === 'reg-past')?.status).toBe('ASISTIO');
      expect(repository.events.get('evt-future-owned')?.organizerId).toBe(substitute.id);
      expect(repository.events.get('evt-future-owned')?.organizerName).toBe('Docente Sustituto');
      expect(repository.events.get('evt-past-owned')?.organizerName).toBe('Usuario Anonimizado');
      expect(repository.favorites).toHaveLength(0);
      expect(repository.notifications).toHaveLength(0);
      expect(repository.questions[0].authorName).toBe('Usuario Anonimizado');
      expect(repository.outboxMessages[0].destination).toBeNull();
      expect(repository.outboxMessages[0].status).toBe('FALLIDO');

      const auditEntry = repository.auditLogs.find((l) => l.action === 'USER_ANONYMIZED');
      expect(auditEntry).toBeDefined();
      const serializedAudit = JSON.stringify(auditEntry);
      expect(serializedAudit).not.toContain('Titular a Suprimir');
      expect(serializedAudit).not.toContain('titular.borrar');
      expect(serializedAudit).not.toContain('Oficial de Protección de Datos');
      expect(auditEntry?.payload).toMatchObject({
        requestReference: 'RAD-2026-0042',
        reasonProvided: true,
        canceledRegistrationsCount: 1,
        handledEventsCount: 1,
        transferOrganizerToId: substitute.id,
      });

      // Doble anonimización rechazada (409).
      await expect(
        service.anonymizeUserByAdmin(
          target.id!,
          { requestReference: 'RAD-2026-0043', reason: 'Reintento inválido de anonimización.' },
          adminActor,
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('rechaza sustituto APROBADOR-only, autoanonimización, último admin y ausencia de transferOrganizerToId (409)', async () => {
      const admin = buildTestUser({
        id: 'admin-only',
        email: 'admin.only@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['ADMINISTRADOR'],
      });
      const approverOnly = buildTestUser({
        id: 'approver-only',
        email: 'approver.only@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['APROBADOR'],
      });
      const organizer = buildTestUser({
        id: 'org-future',
        email: 'org.future@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['PUBLICADOR'],
      });
      repository.users.set(admin.id!, admin);
      repository.users.set(approverOnly.id!, approverOnly);
      repository.users.set(organizer.id!, organizer);
      repository.events.set('evt-act-1', {
        id: 'evt-act-1',
        title: 'Evento Activo Sin Sustituto',
        organizerId: organizer.id!,
        organizerName: 'Usuario Prueba',
        status: 'PENDIENTE_APROBACION',
        startTime: new Date(Date.now() + 86_400_000),
        endTime: new Date(Date.now() + 90_000_000),
        maxCapacity: null,
        availableCapacity: null,
      });

      await expect(
        service.anonymizeUserByAdmin(
          admin.id!,
          { requestReference: 'RAD-SELF-1', reason: 'Intento de autoanonimización administrativa.' },
          { id: admin.id!, permissions: ['ADMINISTRADOR'] },
        ),
      ).rejects.toThrow(ConflictException);

      await expect(
        service.anonymizeUserByAdmin(
          admin.id!,
          { requestReference: 'RAD-LAST-1', reason: 'Intento de eliminar último administrador activo.' },
          otherAdminActor,
        ),
      ).rejects.toThrow(ConflictException);

      await expect(
        service.anonymizeUserByAdmin(
          organizer.id!,
          { requestReference: 'RAD-NOSUB-1', reason: 'Sin especificar sustituto de eventos futuros.' },
          adminActor,
        ),
      ).rejects.toThrow(ConflictException);

      await expect(
        service.anonymizeUserByAdmin(
          organizer.id!,
          {
            requestReference: 'RAD-APPROVER-SUB',
            reason: 'Intento de transferir a cuenta solo APROBADOR.',
            transferOrganizerToId: approverOnly.id!,
          },
          adminActor,
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('impide reactivar o iniciar sesión tras la anonimización tanto en login local como en reingreso Microsoft OIDC', async () => {
      const target = buildTestUser({
        id: 'ms-reentry-target',
        email: 'reingreso.arco@mail.escuelaing.edu.co',
        passwordHash: 'hashed:ClaveSecreta123!',
        microsoftOid: 'oid-arco-123',
        affiliation: 'ESTUDIANTE',
        capabilities: ['PUBLICADOR'],
      });
      repository.users.set(target.id!, target);

      const anonymized = await service.anonymizeUserByAdmin(
        target.id!,
        { requestReference: 'RAD-REENTRY-1', reason: 'Supresión previa a intento de reingreso.' },
        adminActor,
      );

      const userRepoAdapter: IUserRepository = {
        findByEmail: async (email) =>
          [...repository.users.values()].find((u) => u.email.toLowerCase() === email.toLowerCase()) ?? null,
        findById: async (id) => repository.users.get(id) ?? null,
        findSessionStateById: (id) => repository.findSessionStateById(id),
        findByMicrosoftOid: async (oid) =>
          [...repository.users.values()].find((u) => u.microsoftOid === oid) ?? null,
        existsByEmail: async (email) =>
          [...repository.users.values()].some((u) => u.email.toLowerCase() === email.toLowerCase()),
        create: async (user) => user,
        update: async (user) => user,
        syncMicrosoftSignIn: async () => {
          throw new Error('No debe reactivar cuenta suprimida');
        },
        updatePassword: async () => {},
        updateLockout: async () => {},
        setPasswordResetToken: async () => {},
        findByPasswordResetToken: async () => null,
        clearPasswordResetToken: async () => {},
        setEmailVerificationToken: async () => {},
        findByEmailVerificationToken: async () => null,
        markEmailAsVerified: async () => {},
        logAudit: (entry) => repository.logAudit(entry),
      };

      const validator: IAuthValidator = {
        validateRegistration: async () => {},
        validateUserActive: (user) => {
          if (!user.isActive) {
            throw new UnauthorizedException('Credenciales inválidas o cuenta inactiva.');
          }
        },
      };

      const refreshTokensStub: IRefreshTokenRepository = {
        create: async (input) => ({
          id: 'rt-1',
          userId: input.userId,
          tokenHash: input.tokenHash,
          isRevoked: false,
          expiresAt: input.expiresAt,
          sessionStartedAt: input.sessionStartedAt,
          absoluteExpiresAt: input.absoluteExpiresAt,
          createdAt: new Date(),
          replacedBy: null,
        }),
        findByTokenHash: async () => null,
        revoke: async () => {},
        revokeAllForUser: async () => {},
      };

      const authService = new AuthServiceImpl(userRepoAdapter, validator, hasher, logger, refreshTokensStub, {
        allowLocalLogin: true,
        requireEmailVerification: true,
      });

      await expect(
        authService.login({ email: 'reingreso.arco@mail.escuelaing.edu.co', password: 'ClaveSecreta123!' }),
      ).rejects.toThrow(UnauthorizedException);
      const expectedReplacementEmail = `anonymized_${anonymized.anonymizedUserId}@anonymized.invalid`;
      expect(repository.users.get(target.id!)?.email).toBe(expectedReplacementEmail);
      await expect(
        authService.login({ email: expectedReplacementEmail, password: 'ClaveSecreta123!' }),
      ).rejects.toThrow(UnauthorizedException);

      const oidcStub: IMicrosoftOidcClient = {
        buildAuthorizationUrl: () => 'https://login.microsoftonline.com/mock',
        exchangeAndVerify: async () => ({
          oid: 'oid-arco-123',
          tenantId: 'tenant-eci',
          email: 'reingreso.arco@mail.escuelaing.edu.co',
          emailVerified: true,
          fullName: 'Persona Nueva Homónima',
        }),
      };

      const msService = new MicrosoftAuthService(oidcStub, userRepoAdapter, refreshTokensStub, logger, {
        allowedTenants: ['tenant-eci'],
        dataConsentVersion: '2026-12',
      });

      const begin = msService.begin('/');
      const outcome = await msService.complete({
        code: 'ms-code',
        state: begin.flow.state,
        flow: { ...begin.flow, kind: 'flow', exp: Date.now() + 60_000 },
        ipAddress: '127.0.0.1',
      });

      expect(outcome.kind).toBe('welcome');
      expect(repository.users.get(target.id!)?.isActive).toBe(false);
      expect(repository.users.get(target.id!)?.capabilities).toEqual([]);
      expect(repository.users.get(target.id!)?.microsoftOid).toBeNull();
    });

    it('libera cupos con tope estricto <= maxCapacity en múltiples eventos y excluye estados no activos', async () => {
      const target = buildTestUser({ id: 'cap-target', email: 'cap.target@mail.escuelaing.edu.co' });
      repository.users.set(target.id!, target);
      const nowMs = Date.now();
      const futureStart = new Date(nowMs + 86_400_000);
      const futureEnd = new Date(nowMs + 90_000_000);

      repository.events.set('evt-pub-room', {
        id: 'evt-pub-room',
        title: 'Publicado Con Margen',
        organizerId: 'org-1',
        organizerName: 'Org',
        status: 'PUBLICADO',
        startTime: futureStart,
        endTime: futureEnd,
        maxCapacity: 5,
        availableCapacity: 4,
      });
      repository.events.set('evt-pub-at-ceil', {
        id: 'evt-pub-at-ceil',
        title: 'Publicado Ya Lleno de Aforo Disponible',
        organizerId: 'org-1',
        organizerName: 'Org',
        status: 'PUBLICADO',
        startTime: futureStart,
        endTime: futureEnd,
        maxCapacity: 5,
        availableCapacity: 5,
      });
      repository.events.set('evt-pending-hold', {
        id: 'evt-pending-hold',
        title: 'Pendiente Aprobación con Cupo Retenido',
        organizerId: 'org-1',
        organizerName: 'Org',
        status: 'PENDIENTE_APROBACION',
        startTime: futureStart,
        endTime: futureEnd,
        maxCapacity: 4,
        availableCapacity: 2,
      });
      repository.events.set('evt-unlimited', {
        id: 'evt-unlimited',
        title: 'Evento Libre Sin Aforo',
        organizerId: 'org-1',
        organizerName: 'Org',
        status: 'PUBLICADO',
        startTime: futureStart,
        endTime: futureEnd,
        maxCapacity: null,
        availableCapacity: null,
      });
      repository.events.set('evt-cancelled', {
        id: 'evt-cancelled',
        title: 'Cancelado No Incrementa',
        organizerId: 'org-1',
        organizerName: 'Org',
        status: 'CANCELADO',
        startTime: futureStart,
        endTime: futureEnd,
        maxCapacity: 10,
        availableCapacity: 3,
      });
      repository.events.set('evt-rejected', {
        id: 'evt-rejected',
        title: 'Rechazado No Incrementa',
        organizerId: 'org-1',
        organizerName: 'Org',
        status: 'RECHAZADO',
        startTime: futureStart,
        endTime: futureEnd,
        maxCapacity: 10,
        availableCapacity: 6,
      });

      for (const evId of [
        'evt-pub-room',
        'evt-pub-at-ceil',
        'evt-pending-hold',
        'evt-unlimited',
        'evt-cancelled',
        'evt-rejected',
      ]) {
        repository.registrations.push({
          id: `reg-${evId}`,
          eventId: evId,
          userId: target.id!,
          status: 'CONFIRMADA',
          registeredAt: new Date(nowMs - 3_600_000),
          cancelledAt: null,
        });
      }

      const res = await service.anonymizeUserByAdmin(
        target.id!,
        { requestReference: 'RAD-CAP-MULTI', reason: 'Validación multi-evento de liberación de cupos.' },
        adminActor,
      );

      expect(res.canceledRegistrationsCount).toBe(6);
      expect(repository.events.get('evt-pub-room')?.availableCapacity).toBe(5);
      expect(repository.events.get('evt-pub-at-ceil')?.availableCapacity).toBe(5);
      expect(repository.events.get('evt-pending-hold')?.availableCapacity).toBe(3);
      expect(repository.events.get('evt-unlimited')?.availableCapacity).toBeNull();
      expect(repository.events.get('evt-cancelled')?.availableCapacity).toBe(3);
      expect(repository.events.get('evt-rejected')?.availableCapacity).toBe(6);
    });

    it('conserva evidencia histórica (content/payload) en NotificationOutbox ENVIADO/FALLIDO y elimina correos en campos alternativos, errores y payloads', async () => {
      const target = buildTestUser({
        id: 'outbox-target',
        email: 'outbox.target@mail.escuelaing.edu.co',
        emailVerificationToken: 'verify-tok-outbox-123',
      });
      repository.users.set(target.id!, target);
      repository.auditLogs.push({
        actorId: target.id!,
        action: 'USER_LOGIN',
        targetEntity: 'User',
        targetId: target.id!,
        payload: { previousHistory: true },
        ipAddress: '10.0.0.1',
      });
      repository.outboxMessages.push(
        {
          id: 'msg-pending',
          recipientId: target.id!,
          destination: target.email,
          subject: 'Recordatorio pendiente',
          content: 'Tu cupo para "Feria" está confirmado (código verify-tok-outbox-123).',
          payload: { linkUrl: '/events/e1', type: 'RESERVA_CONFIRMADA', email: target.email },
          status: 'PENDIENTE',
          lastError: null,
        },
        {
          id: 'msg-inprogress',
          recipientId: target.id!,
          destination: target.email,
          subject: 'Envío en curso',
          content: 'Notificación en progreso para outbox.target@mail.escuelaing.edu.co.',
          payload: { linkUrl: '/events/e4', type: 'INFO' },
          status: 'EN_PROCESO',
          lastError: null,
        },
        {
          id: 'msg-sent',
          recipientId: target.id!,
          destination: target.email,
          subject: 'Aviso ya enviado para outbox.target@mail.escuelaing.edu.co',
          content: 'Tu cupo para "Charla" quedó registrado.',
          payload: { linkUrl: '/events/e2', type: 'RESERVA_CONFIRMADA', recipientEmail: target.email },
          status: 'ENVIADO',
          lastError: null,
        },
        {
          id: 'msg-failed',
          recipientId: target.id!,
          destination: target.email,
          subject: 'Reintento DLQ fallido',
          content: 'Confirmación con fallo previo del proveedor.',
          payload: { linkUrl: '/events/e3', type: 'INFO' },
          status: 'FALLIDO',
          lastError: '550 5.1.1 Recipient <outbox.target@mail.escuelaing.edu.co> rejected',
        },
      );

      await service.anonymizeUserByAdmin(
        target.id!,
        { requestReference: 'RAD-OUTBOX-1', reason: 'Validar conservación histórica de notificaciones.' },
        adminActor,
      );

      const pending = repository.outboxMessages.find((m) => m.id === 'msg-pending')!;
      expect(pending.status).toBe('FALLIDO');
      expect(pending.destination).toBeNull();
      expect(pending.lastError).toBe('Canceled due to user anonymization');
      expect(pending.content).toBe('Tu cupo para "Feria" está confirmado (código [token suprimido]).');
      expect(pending.payload).toEqual({
        linkUrl: '/events/e1',
        type: 'RESERVA_CONFIRMADA',
        email: '[correo suprimido]',
      });

      const inProgress = repository.outboxMessages.find((m) => m.id === 'msg-inprogress')!;
      expect(inProgress.status).toBe('FALLIDO');
      expect(inProgress.destination).toBeNull();
      expect(inProgress.lastError).toBe('Canceled due to user anonymization');
      expect(inProgress.content).toBe('Notificación en progreso para [correo suprimido].');
      expect(inProgress.payload).toEqual({ linkUrl: '/events/e4', type: 'INFO' });

      const sent = repository.outboxMessages.find((m) => m.id === 'msg-sent')!;
      expect(sent.status).toBe('ENVIADO');
      expect(sent.destination).toBeNull();
      expect(sent.subject).toBe('Aviso ya enviado para [correo suprimido]');
      expect(sent.content).toBe('Tu cupo para "Charla" quedó registrado.');
      expect(sent.payload).toEqual({
        linkUrl: '/events/e2',
        type: 'RESERVA_CONFIRMADA',
        recipientEmail: '[correo suprimido]',
      });

      const failed = repository.outboxMessages.find((m) => m.id === 'msg-failed')!;
      expect(failed.status).toBe('FALLIDO');
      expect(failed.destination).toBeNull();
      expect(failed.lastError).toBe('550 5.1.1 Recipient <[correo suprimido]> rejected');
      expect(failed.content).toBe('Confirmación con fallo previo del proveedor.');
      expect(failed.payload).toEqual({ linkUrl: '/events/e3', type: 'INFO' });

      const serializedOutbox = JSON.stringify(repository.outboxMessages);
      expect(serializedOutbox).not.toContain('outbox.target@mail.escuelaing.edu.co');
      expect(serializedOutbox).not.toContain('verify-tok-outbox-123');
      expect(serializedOutbox).not.toContain('Usuario Prueba');
      expect(repository.auditLogs[0]).toMatchObject({ action: 'USER_LOGIN', targetId: target.id });
    });

    it('purga nombres cortos, tokens reset/OID y estructuras JSON anidadas en NotificationOutbox sin corromper palabras comunes', async () => {
      const target = buildTestUser({
        id: 'nested-outbox-target',
        email: 'ana@mail.escuelaing.edu.co',
        passwordResetToken: 'reset-secret-999',
        microsoftOid: 'oid-ana-777',
        profile: new UserProfile({
          fullName: 'Ana',
          facultyId: 'fac-sistemas',
          academicProgram: 'Ingeniería',
          interests: [],
          avatarUrl: null,
          isAuthorizedOrganizer: false,
          habeasDataAcceptedAt: new Date(),
        }),
      });
      repository.users.set(target.id!, target);
      repository.outboxMessages.push({
        id: 'msg-nested-sent',
        recipientId: target.id!,
        destination: 'ana@mail.escuelaing.edu.co',
        subject: 'Hola Ana, evento esta semana para ana@mail.escuelaing.edu.co',
        content: 'Enlace reset-secret-999 / OID oid-ana-777 y contacto alternativo (315) 444-1122',
        payload: {
          type: 'EVENTO_APROBADO',
          linkUrl: '/events/evt-1?token=reset-secret-999&userId=11111111-2222-4333-8444-555555555555&view=1',
          cc: ['ana@mail.escuelaing.edu.co', 'alias.ana@escuelaing.edu.co'],
          headers: { 'Reply-To': 'rebote@escuelaing.edu.co' },
          recipient: { name: 'Ana', phone: '+57 315-444-1122' },
        },
        status: 'ENVIADO',
        lastError: null,
      });

      await service.anonymizeUserByAdmin(
        target.id!,
        { requestReference: 'RAD-NESTED-1', reason: 'Limpieza integral de JSON anidado en outbox.' },
        adminActor,
      );

      const scrubbed = repository.outboxMessages[0];
      expect(scrubbed.status).toBe('ENVIADO');
      expect(scrubbed.destination).toBeNull();
      expect(scrubbed.subject).toBe('Hola Usuario Anonimizado, evento esta semana para [correo suprimido]');
      expect(scrubbed.content).toBe('Enlace [token suprimido] / OID [token suprimido] y contacto alternativo [teléfono suprimido]');
      expect(scrubbed.payload).toEqual({
        type: 'EVENTO_APROBADO',
        linkUrl: '/events/evt-1?view=1',
        cc: ['[correo suprimido]', '[correo suprimido]'],
        headers: { 'Reply-To': '[correo suprimido]' },
        recipient: { name: 'Usuario Anonimizado', phone: '[teléfono suprimido]' },
      });
    });

    it('no entrega exportación administrativa ni autoservicio si falla el registro de auditoría', async () => {
      const target = buildTestUser({ id: 'atomic-export-user', email: 'atomic.export@mail.escuelaing.edu.co' });
      repository.users.set(target.id!, target);
      vi.spyOn(repository, 'logAudit').mockRejectedValueOnce(new Error('audit_logs write failure'));

      await expect(
        service.exportUserDataByAdmin(target.id!, { ticketReference: 'HD-FAIL-1' }, adminActor, '127.0.0.1'),
      ).rejects.toThrow('audit_logs write failure');

      vi.spyOn(repository, 'logAudit').mockRejectedValueOnce(new Error('audit_logs self failure'));
      await expect(service.exportUserData(target.id!, '127.0.0.1')).rejects.toThrow('audit_logs self failure');
    });

    it('impide que un actor revocado concurrentemente modifique permisos/estado o que una cuenta anonimizada sea reactivada', async () => {
      const admin1 = buildTestUser({
        id: 'adm-gov-1',
        email: 'adm.gov1@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['ADMINISTRADOR'],
      });
      const admin2 = buildTestUser({
        id: 'adm-gov-2',
        email: 'adm.gov2@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['ADMINISTRADOR'],
      });
      const admin3 = buildTestUser({
        id: 'adm-gov-3',
        email: 'adm.gov3@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['ADMINISTRADOR'],
      });
      repository.users.set(admin1.id!, admin1);
      repository.users.set(admin2.id!, admin2);
      repository.users.set(admin3.id!, admin3);

      // Concurrentemente adm-gov-1 anonimiza a adm-gov-2 mientras adm-gov-2 intenta revocar a adm-gov-3.
      const [anonRes, revokeRes] = await Promise.allSettled([
        service.anonymizeUserByAdmin(
          admin2.id!,
          { requestReference: 'RAD-GOV-RACE', reason: 'Anonimización concurrente con gobernanza.' },
          { id: admin1.id!, permissions: ['ADMINISTRADOR'] },
        ),
        service.updateUserPermissions(
          admin3.id!,
          { permissions: [] },
          { id: admin2.id!, permissions: ['ADMINISTRADOR'] },
          '127.0.0.1',
        ),
      ]);

      expect(anonRes.status).toBe('fulfilled');
      expect(revokeRes.status).toBe('rejected');
      if (revokeRes.status === 'rejected') {
        expect(revokeRes.reason).toBeInstanceOf(ForbiddenException);
      }
      expect(repository.users.get(admin3.id!)?.hasCapability('ADMINISTRADOR')).toBe(true);

      // No se puede reactivar ni asignar capacidades heredadas a la cuenta ya anonimizada.
      await expect(
        service.updateUserStatus(
          admin2.id!,
          { isActive: true, reason: 'Intento de reactivación indebida' },
          { id: admin1.id!, permissions: ['ADMINISTRADOR'] },
        ),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.updateOrganizerStatus(
          admin2.id!,
          { isAuthorizedOrganizer: true },
          { id: admin1.id!, permissions: ['ADMINISTRADOR'] },
        ),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('Administración de usuarios y gobernanza (RF-ADM-01, RF-ADM-03, RN-022)', () => {
    it('lista usuarios paginados con filtros', async () => {
      repository.users.set('u1', buildTestUser({ id: 'u1', email: 'u1@mail.escuelaing.edu.co' }));
      repository.users.set('u2', buildTestUser({ id: 'u2', email: 'u2@mail.escuelaing.edu.co' }));

      const result = await service.listUsers({ page: 1, limit: 10 }, adminActor);

      expect(result.items).toHaveLength(2);
      expect(result.total).toBe(2);
    });

    it('asigna un nuevo rol institucional registrando auditoría administrativa (RF-ADM-03)', async () => {
      const user = buildTestUser({ role: 'ESTUDIANTE' });
      repository.users.set(user.id!, user);

      const updated = await service.updateUserRole(user.id!, { role: 'MODERADOR' }, adminActor);

      expect(updated.role).toBe('MODERADOR');
      expect(repository.auditLogs.some((l) => l.action === 'ADMIN_ROLE_UPDATED')).toBe(true);
    });

    it('ejecuta saneamiento integral de actividades y alertas al desactivar usuario (MC-RN-114)', async () => {
      const target = buildTestUser({
        id: 'org-deact-1',
        email: 'org.deact@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['PUBLICADOR'],
        isActive: true,
      });
      const approver = buildTestUser({
        id: 'approver-alert-1',
        email: 'approver.alert@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['APROBADOR'],
        isActive: true,
      });
      const otherOrganizerEventId = 'evt-other-pub';
      repository.users.set(target.id!, target);
      repository.users.set(approver.id!, approver);

      const futureStart = new Date(Date.now() + 48 * 60 * 60 * 1000);
      const futureEnd = new Date(futureStart.getTime() + 2 * 60 * 60 * 1000);
      const pastStart = new Date(Date.now() - 48 * 60 * 60 * 1000);
      const pastEnd = new Date(pastStart.getTime() + 2 * 60 * 60 * 1000);

      repository.events.set('evt-pend', {
        id: 'evt-pend',
        title: 'Pendiente del suspendido',
        organizerId: target.id!,
        organizerName: 'Organizador',
        status: 'PENDIENTE_APROBACION',
        startTime: futureStart,
        endTime: futureEnd,
        maxCapacity: 20,
        availableCapacity: 20,
        cancellationReason: null,
        rejectionReason: null,
      });
      repository.events.set('evt-pub-future', {
        id: 'evt-pub-future',
        title: 'Publicado futuro del suspendido',
        organizerId: target.id!,
        organizerName: 'Organizador',
        status: 'PUBLICADO',
        startTime: futureStart,
        endTime: futureEnd,
        maxCapacity: 30,
        availableCapacity: 29,
        cancellationReason: null,
        rejectionReason: null,
      });
      repository.events.set('evt-pub-past', {
        id: 'evt-pub-past',
        title: 'Publicado pasado intacto',
        organizerId: target.id!,
        organizerName: 'Organizador',
        status: 'PUBLICADO',
        startTime: pastStart,
        endTime: pastEnd,
        maxCapacity: 30,
        availableCapacity: 25,
      });
      repository.events.set('evt-rejected', {
        id: 'evt-rejected',
        title: 'Rechazado intacto',
        organizerId: target.id!,
        organizerName: 'Organizador',
        status: 'RECHAZADO',
        startTime: futureStart,
        endTime: futureEnd,
        maxCapacity: null,
        availableCapacity: null,
        rejectionReason: 'Motivo original de rechazo',
      });
      repository.events.set(otherOrganizerEventId, {
        id: otherOrganizerEventId,
        title: 'Evento externo',
        organizerId: 'other-org',
        organizerName: 'Otro',
        status: 'PUBLICADO',
        startTime: futureStart,
        endTime: futureEnd,
        maxCapacity: 10,
        availableCapacity: 8,
      });

      repository.registrations.push(
        {
          id: 'reg-future',
          eventId: otherOrganizerEventId,
          userId: target.id!,
          status: 'CONFIRMADA',
          registeredAt: new Date(),
          cancelledAt: null,
        },
        {
          id: 'reg-past-attended',
          eventId: 'evt-pub-past',
          userId: target.id!,
          status: 'ASISTIO',
          registeredAt: pastStart,
          cancelledAt: null,
        },
      );

      const updated = await service.updateUserStatus(
        target.id!,
        { isActive: false, reason: '  Falta disciplinaria grave  ' },
        adminActor,
      );

      expect(updated.isActive).toBe(false);
      expect(repository.events.get('evt-pend')?.status).toBe('CANCELADO');
      expect(repository.events.get('evt-pend')?.cancellationReason).toContain('Falta disciplinaria grave');
      expect(repository.events.get('evt-pend')?.rejectionReason).toBeNull();

      expect(repository.events.get('evt-pub-future')?.status).toBe('PENDIENTE_APROBACION');
      expect(repository.events.get('evt-pub-past')?.status).toBe('PUBLICADO');
      expect(repository.events.get('evt-rejected')?.status).toBe('RECHAZADO');
      expect(repository.events.get('evt-rejected')?.rejectionReason).toBe('Motivo original de rechazo');

      expect(repository.registrations.find((r) => r.id === 'reg-future')?.status).toBe('CANCELADA');
      expect(repository.registrations.find((r) => r.id === 'reg-past-attended')?.status).toBe('ASISTIO');
      expect(repository.events.get(otherOrganizerEventId)?.availableCapacity).toBe(9);
      expect(repository.users.get(target.id!)?.tokenVersion).toBe(1);
      expect(repository.revokedTokenUserIds).toContain(target.id);
      expect(repository.notifications.some((n) => n.userId === approver.id && n.type === 'ALERTA_PRIORITARIA')).toBe(
        true,
      );
      expect(repository.outboxMessages.some((m) => m.recipientId === approver.id)).toBe(true);
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ userId: target.id }),
        expect.stringContaining('Saneamiento de actividades'),
      );
      expect(repository.auditLogs.some((l) => l.action === 'ADMIN_USER_SUSPENDED')).toBe(true);
    });

    it('exige reason válido (5..300 chars) al desactivar y permite reactivar sin reason', async () => {
      const user = buildTestUser({ id: 'u-reason-test', isActive: true });
      repository.users.set(user.id!, user);

      for (const badReason of [undefined, '', '     ', 'abcd', 'a'.repeat(301)]) {
        await expect(
          service.updateUserStatus(
            user.id!,
            { isActive: false, ...(badReason !== undefined ? { reason: badReason } : {}) },
            adminActor,
          ),
        ).rejects.toThrow(BadRequestException);
      }
      expect(repository.users.get(user.id!)?.isActive).toBe(true);

      await service.updateUserStatus(user.id!, { isActive: false, reason: 'Suspensión válida' }, adminActor);
      expect(repository.users.get(user.id!)?.isActive).toBe(false);

      const reactivated = await service.updateUserStatus(user.id!, { isActive: true }, adminActor);
      expect(reactivated.isActive).toBe(true);
    });

    it('concede permisos de organizador oficial para publicación directa (RF-ADM-01, RN-002)', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const updated = await service.updateOrganizerStatus(
        user.id!,
        { isAuthorizedOrganizer: true },
        adminActor,
      );

      expect(updated.isAuthorizedOrganizer).toBe(true);
      expect(updated.permissions).toEqual(['PUBLICADOR']);
      expect(repository.auditLogs.some((l) => l.action === 'ADMIN_ORGANIZER_STATUS_UPDATED')).toBe(true);
    });
  });

  describe('Gestión unificada de capacidades (PR-1.4)', () => {
    it('consulta y actualiza capacidades devolviendo sessionsRevoked solo al retirar APROBADOR o ADMINISTRADOR', async () => {
      const target = buildTestUser({
        id: '11111111-1111-4111-8111-111111111111',
        email: 'docente@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: [],
      });
      repository.users.set(target.id!, target);

      const initial = await service.getUserPermissions(target.id!, adminActor);
      expect(initial).toMatchObject({
        userId: target.id,
        affiliation: 'PERSONAL',
        permissions: [],
        role: 'DOCENTE',
        isAuthorizedOrganizer: false,
      });

      const granted = await service.updateUserPermissions(
        target.id!,
        { permissions: ['PUBLICADOR', 'APROBADOR'] },
        adminActor,
        '10.0.0.1',
      );
      expect(granted).toMatchObject({
        permissions: ['PUBLICADOR', 'APROBADOR'],
        role: 'MODERADOR',
        isAuthorizedOrganizer: true,
        sessionsRevoked: false,
      });

      const removedApprover = await service.updateUserPermissions(
        target.id!,
        { permissions: ['PUBLICADOR'] },
        adminActor,
        '10.0.0.1',
      );
      expect(removedApprover).toMatchObject({
        permissions: ['PUBLICADOR'],
        role: 'DOCENTE',
        isAuthorizedOrganizer: true,
        sessionsRevoked: true,
      });
      expect((await repository.findById(target.id!))?.tokenVersion).toBe(1);
    });

    it('protege auto-revocación, último administrador activo, cuentas inactivas y usuarios inexistentes', async () => {
      const admin = buildTestUser({
        id: 'admin-solo',
        email: 'admin@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['ADMINISTRADOR', 'APROBADOR', 'PUBLICADOR'],
      });
      const inactive = buildTestUser({
        id: 'inactive-user',
        email: 'inactivo@mail.escuelaing.edu.co',
        isActive: false,
      });
      repository.users.set(admin.id!, admin);
      repository.users.set(inactive.id!, inactive);

      await expect(
        service.updateUserPermissions(
          admin.id!,
          { permissions: ['PUBLICADOR'] },
          { id: admin.id!, permissions: ['ADMINISTRADOR'] },
          '127.0.0.1',
        ),
      ).rejects.toThrow(ConflictException);

      await expect(
        service.updateUserPermissions(admin.id!, { permissions: ['PUBLICADOR'] }, otherAdminActor, '127.0.0.1'),
      ).rejects.toThrow(ConflictException);

      await expect(
        service.updateUserPermissions(inactive.id!, { permissions: ['PUBLICADOR'] }, otherAdminActor, '127.0.0.1'),
      ).rejects.toThrow(ConflictException);

      await expect(service.getUserPermissions('no-existe', adminActor)).rejects.toThrow(ResourceNotFoundException);
    });

    it('updateOrganizerStatus sincroniza únicamente PUBLICADOR conservando APROBADOR y ADMINISTRADOR', async () => {
      const mod = buildTestUser({
        id: 'mod-sync',
        affiliation: 'PERSONAL',
        capabilities: ['PUBLICADOR', 'APROBADOR'],
      });
      repository.users.set(mod.id!, mod);

      const updated = await service.updateOrganizerStatus(mod.id!, { isAuthorizedOrganizer: false }, adminActor);
      expect(updated.permissions).toEqual(['APROBADOR']);
      expect(updated.role).toBe('MODERADOR');
      expect(updated.isAuthorizedOrganizer).toBe(true);
    });

    it('listUsers permite filtrar por capacidad exacta', async () => {
      repository.users.set('u1', buildTestUser({ id: 'u1', affiliation: 'ESTUDIANTE', capabilities: [] }));
      repository.users.set(
        'u2',
        buildTestUser({ id: 'u2', email: 'pub@escuelaing.edu.co', affiliation: 'PERSONAL', capabilities: ['PUBLICADOR'] }),
      );

      const filtered = await service.listUsers({ page: 1, limit: 10, permission: 'PUBLICADOR' }, adminActor);
      expect(filtered.items.map((u) => u.id)).toEqual(['u2']);
    });

    it.each<[string, unknown]>([
      ['actor omitido (undefined)', undefined],
      ['actor null', null],
      ['ID como texto plano (bypass)', 'admin-1'],
      ['actor con id vacío aunque tenga ADMINISTRADOR', { id: '  ', permissions: ['ADMINISTRADOR'] }],
      ['sin capacidades', { id: 'non-admin', permissions: [] }],
      ['PUBLICADOR', { id: 'non-admin', permissions: ['PUBLICADOR'] }],
      ['APROBADOR', { id: 'non-admin', permissions: ['APROBADOR'] }],
      ['PUBLICADOR + APROBADOR', { id: 'non-admin', permissions: ['PUBLICADOR', 'APROBADOR'] }],
    ])('rechaza operaciones administrativas de usuarios en capa de servicio para %s con 403 sin tocar el repositorio', async (_label, invalidActor) => {
      const target = buildTestUser({ id: 'target-adm-guard' });
      repository.users.set(target.id!, target);
      const spies = [
        vi.spyOn(repository, 'findPaginated'),
        vi.spyOn(repository, 'findById'),
        vi.spyOn(repository, 'exportAdminPersonalData'),
        vi.spyOn(repository, 'anonymizeUserByAdmin'),
        vi.spyOn(repository, 'updatePermissions'),
        vi.spyOn(repository, 'updateRole'),
        vi.spyOn(repository, 'updateStatus'),
        vi.spyOn(repository, 'updateOrganizerStatus'),
        vi.spyOn(repository, 'logAudit'),
      ];
      const actor = invalidActor as unknown as UsersAdminActor;

      await expect(service.listUsers({ page: 1, limit: 10 }, actor)).rejects.toThrow(ForbiddenException);
      await expect(service.getUserById(target.id!, actor)).rejects.toThrow(ForbiddenException);
      await expect(service.getUserPermissions(target.id!, actor)).rejects.toThrow(ForbiddenException);
      await expect(service.exportUserDataByAdmin(target.id!, {}, actor)).rejects.toThrow(ForbiddenException);
      await expect(
        service.anonymizeUserByAdmin(
          target.id!,
          { requestReference: 'RAD-GUARD-1', reason: 'Sin permisos administrativos.' },
          actor,
        ),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.updateUserPermissions(target.id!, { permissions: ['PUBLICADOR'] }, actor, '127.0.0.1'),
      ).rejects.toThrow(ForbiddenException);
      await expect(service.updateUserRole(target.id!, { role: 'ADMIN' }, actor, '127.0.0.1')).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        service.updateUserStatus(target.id!, { isActive: false, reason: 'Sin permiso' }, actor, '127.0.0.1'),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.updateOrganizerStatus(target.id!, { isAuthorizedOrganizer: true }, actor, '127.0.0.1'),
      ).rejects.toThrow(ForbiddenException);

      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
      expect(repository.auditLogs).toHaveLength(0);
    });
  });

  describe('PR-3.3 Propiedad exclusiva de notificaciones y Unit of Work en Users', () => {
    it('PrismaUserProfileRepository no accede directamente a in_app_notifications ni notification_outbox', () => {
      const repoSource = readFileSync(
        resolve(__dirname, '../../../src/modules/users/repositories/prisma/prisma-user-profile.repository.ts'),
        'utf8',
      );
      expect(repoSource).not.toContain('inAppNotification');
      expect(repoSource).not.toContain('notificationOutbox');
      expect(repoSource).not.toContain('in_app_notifications');
      expect(repoSource).not.toContain('notification_outbox');
    });

    it('updateUserStatus(false), anonymizeUserByAdmin y exportUserDataByAdmin coordinan outbox/lifecycle port en IUnitOfWork y revierten en fallo', async () => {
      const organizer = buildTestUser({
        id: 'org-deact-1',
        email: 'org.deact@escuelaing.edu.co',
        tokenVersion: 4,
      });
      const admin = buildTestUser({
        id: adminActor.id,
        email: 'admin@escuelaing.edu.co',
        capabilities: ['ADMINISTRADOR'],
        role: 'ADMIN',
      });
      repository.users.set(organizer.id!, organizer);
      repository.users.set(admin.id!, admin);
      repository.users.set(
        'apr-1',
        buildTestUser({
          id: 'apr-1',
          email: 'apr1@escuelaing.edu.co',
          capabilities: ['APROBADOR'],
        }),
      );
      repository.events.set('evt-pend-1', {
        id: 'evt-pend-1',
        title: 'Taller Pendiente',
        organizerId: organizer.id!,
        organizerName: organizer.fullName,
        status: 'PENDIENTE_APROBACION',
        startTime: new Date(Date.now() + 86_400_000),
        endTime: new Date(Date.now() + 90_000_000),
        maxCapacity: 50,
        availableCapacity: 50,
      });
      repository.events.set('evt-pub-1', {
        id: 'evt-pub-1',
        title: 'Foro Publicado',
        organizerId: organizer.id!,
        organizerName: organizer.fullName,
        status: 'PUBLICADO',
        startTime: new Date(Date.now() + 86_400_000),
        endTime: new Date(Date.now() + 90_000_000),
        maxCapacity: 50,
        availableCapacity: 48,
      });

      const enqueuedBatches: TransactionalNotificationDraft[] = [];
      const uow = createPrismaUnitOfWork({
        $transaction: async (fn) => {
          const snapUsers = new Map(repository.users);
          const snapEvents = new Map(
            Array.from(repository.events.entries()).map(([k, v]) => [k, { ...v }]),
          );
          try {
            return await fn({});
          } catch (error) {
            repository.users.clear();
            for (const [k, v] of snapUsers.entries()) repository.users.set(k, v);
            repository.events.clear();
            for (const [k, v] of snapEvents.entries()) repository.events.set(k, v);
            throw error;
          }
        },
      });

      const outboxWriter: ITransactionalOutboxWriter = {
        enqueue: vi.fn(),
        enqueueBatch: vi.fn(async (_tx, drafts) => {
          enqueuedBatches.push(...drafts);
        }),
      };
      const lifecyclePort: INotificationUserLifecyclePort = {
        scrubAndDeleteUserNotificationsInTx: vi.fn().mockResolvedValue(undefined),
        findUserNotificationsForExport: vi.fn().mockResolvedValue([
          {
            id: 'notif-port-1',
            title: 'Aviso desde puerto',
            message: 'Leído por puerto',
            type: 'INFO',
            isRead: true,
            readAt: new Date('2026-12-10T10:00:00.000Z'),
            linkUrl: null,
            createdAt: new Date('2026-12-10T09:00:00.000Z'),
          },
        ]),
      };

      const atomicService = new UsersServiceImpl(repository, hasher, logger, {
        unitOfWork: uow,
        outboxWriter,
        notificationLifecyclePort: lifecyclePort,
      });

      const exported = await atomicService.exportUserDataByAdmin(
        organizer.id!,
        { ticketReference: 'RAD-PORT-1' },
        adminActor,
      );
      expect(lifecyclePort.findUserNotificationsForExport).toHaveBeenCalledWith(
        organizer.id!,
        expect.anything(),
      );
      expect(exported.notifications).toHaveLength(1);
      expect(exported.notifications[0]!.id).toBe('notif-port-1');

      await atomicService.updateUserStatus(
        organizer.id!,
        { isActive: false, reason: 'Licencia temporal' },
        adminActor,
      );
      expect(enqueuedBatches.some((d) => d.eventType === 'EVENT_CANCELLED' || d.eventType === 'USER_ORGANIZER_DEACTIVATED_ALERT')).toBe(true);
      expect(
        enqueuedBatches
          .filter((d) => d.eventType === 'USER_ORGANIZER_DEACTIVATED_ALERT')
          .every((d) => d.idempotencyKey.endsWith(':tv5')),
      ).toBe(true);

      await atomicService.anonymizeUserByAdmin(
        organizer.id!,
        {
          requestReference: 'RAD-ANON-PORT',
          reason: 'Derecho de supresión',
          transferOrganizerToId: adminActor.id,
        },
        adminActor,
      );
      expect(lifecyclePort.scrubAndDeleteUserNotificationsInTx).toHaveBeenCalledTimes(1);

      const failingPort: INotificationUserLifecyclePort = {
        scrubAndDeleteUserNotificationsInTx: vi.fn().mockRejectedValue(new Error('scrub failure')),
        findUserNotificationsForExport: vi.fn().mockRejectedValue(new Error('audit/export fail')),
      };
      const target2 = buildTestUser({ id: 'target-rollback-2', email: 't2@mail.escuelaing.edu.co' });
      repository.users.set(target2.id!, target2);
      const failingAtomic = new UsersServiceImpl(repository, hasher, logger, {
        unitOfWork: uow,
        outboxWriter,
        notificationLifecyclePort: failingPort,
      });

      await expect(
        failingAtomic.anonymizeUserByAdmin(
          target2.id!,
          { requestReference: 'RAD-FAIL', reason: 'Rollback check' },
          adminActor,
        ),
      ).rejects.toThrow('scrub failure');
      expect((await repository.findById(target2.id!))?.email).toBe('t2@mail.escuelaing.edu.co');

      await expect(
        failingAtomic.exportUserDataByAdmin(target2.id!, { ticketReference: 'RAD-FAIL-EXP' }, adminActor),
      ).rejects.toThrow('audit/export fail');
    });
  });

  describe('PR-3.7 Gestión segura de fotos de perfil y compensación en almacenamiento', () => {
    const createFastPngProcessor = (): ImageProcessorPort => ({
      process: async () => ({
        buffer: Buffer.from('png-stub'),
        mimeType: 'image/png',
        detectedFormat: 'PNG',
        extension: 'png',
        sizeBytes: 8,
        width: 16,
        height: 16,
      }),
    });

    it('sube foto validada con sharp sin EXIF, reemplaza foto anterior tras confirmar en BD y elimina con DELETE', async () => {
      const blobStorage = new InMemoryBlobStorageAdapter();
      const imageProcessor = new SharpImageProcessor();
      const user = buildTestUser({
        id: 'user-photo-1',
        profile: new UserProfile({
          userId: 'user-photo-1',
          fullName: 'Usuario Foto 1',
          facultyId: 'fac-sistemas',
          academicProgram: 'Ingeniería de Sistemas',
          interests: [],
          avatarUrl: 'https://graph.microsoft.com/v1.0/me/photo/$value',
          useMicrosoftPhoto: true,
          habeasDataAcceptedAt: new Date(),
        }),
      });
      repository.users.set(user.id!, user);

      const photoService = new UsersServiceImpl(repository, hasher, logger, {
        imageProcessor,
        blobStorage,
      });

      const firstJpeg = await createRealImageBuffer('jpeg', { width: 80, height: 80, withExif: true });
      const firstResult = await photoService.uploadProfilePhoto(
        user.id!,
        { buffer: firstJpeg, declaredMimeType: 'image/jpeg' },
        '10.1.0.10',
      );

      expect(firstResult.useMicrosoftPhoto).toBe(false);
      expect(firstResult.avatarUrl).toMatch(/^https:\/\/storage\.ecimycampus\.test\/avatars\/[0-9a-f-]{36}\.jpg$/);
      expect(blobStorage.objects.size).toBe(1);
      expect(blobStorage.deletedKeys).toHaveLength(0);

      const firstBlob = blobStorage.resolveManagedObject(firstResult.avatarUrl)!;
      const storedFirst = await blobStorage.download(firstBlob.container, firstBlob.objectKey);
      expect((await sharp(storedFirst!.data).metadata()).exif).toBeUndefined();

      // Reemplazo por PNG: debe borrar el blob gestionado anterior solo después de actualizar PostgreSQL
      const secondPng = await createRealImageBuffer('png', { width: 64, height: 64 });
      const secondResult = await photoService.uploadProfilePhoto(
        user.id!,
        { buffer: secondPng, declaredMimeType: 'image/png' },
        '10.1.0.11',
      );
      expect(secondResult.avatarUrl).not.toBe(firstResult.avatarUrl);
      expect(blobStorage.objects.size).toBe(1);
      expect(blobStorage.deletedKeys).toEqual([`${firstBlob.container}/${firstBlob.objectKey}`]);

      // Eliminación explícita limpia avatarUrl y borra el objeto vigente
      await photoService.deleteProfilePhoto(user.id!, '10.1.0.12');
      const afterDelete = await repository.findById(user.id!);
      expect(afterDelete?.profile?.avatarUrl).toBeNull();
      expect(blobStorage.objects.size).toBe(0);
      expect(repository.auditLogs.map((l) => l.action)).toEqual([
        'USER_PROFILE_PHOTO_UPDATED',
        'USER_PROFILE_PHOTO_UPDATED',
        'USER_PROFILE_PHOTO_DELETED',
      ]);
    });

    it('ejecuta compensación borrando el nuevo blob si falla la actualización en PostgreSQL y conserva la foto previa', async () => {
      const blobStorage = new InMemoryBlobStorageAdapter();
      const imageProcessor = new SharpImageProcessor();
      const existingUrl = 'https://storage.ecimycampus.test/avatars/11111111-1111-4111-8111-111111111111.jpg';
      await blobStorage.upload({
        container: 'avatars',
        objectKey: '11111111-1111-4111-8111-111111111111.jpg',
        data: Buffer.from('previous-avatar'),
        contentType: 'image/jpeg',
      });

      const user = buildTestUser({
        id: 'user-photo-comp',
        profile: new UserProfile({
          userId: 'user-photo-comp',
          fullName: 'Usuario Foto Compensación',
          facultyId: 'fac-sistemas',
          academicProgram: 'Ingeniería de Sistemas',
          interests: [],
          avatarUrl: existingUrl,
          useMicrosoftPhoto: false,
          habeasDataAcceptedAt: new Date(),
        }),
      });
      repository.users.set(user.id!, user);

      vi.spyOn(repository, 'updateProfileAvatar').mockRejectedValueOnce(new Error('DB write error'));

      const photoService = new UsersServiceImpl(repository, hasher, logger, {
        imageProcessor,
        blobStorage,
      });

      const validPng = await createRealImageBuffer('png', { width: 40, height: 40 });
      await expect(
        photoService.uploadProfilePhoto(user.id!, { buffer: validPng, declaredMimeType: 'image/png' }),
      ).rejects.toThrow('DB write error');

      // Debe conservar exclusivamente el blob previo y haber compensado el huérfano nuevo
      expect(blobStorage.objects.size).toBe(1);
      expect(await blobStorage.exists('avatars', '11111111-1111-4111-8111-111111111111.jpg')).toBe(true);
      expect((await repository.findById(user.id!))?.profile?.avatarUrl).toBe(existingUrl);
    });

    it('registra trazabilidad MEDIA_BLOB_CLEANUP_PENDING si falla borrar el objeto anterior tras confirmar en BD y lo recupera reconciliando', async () => {
      const blobStorage = new InMemoryBlobStorageAdapter();
      const imageProcessor = new SharpImageProcessor();
      const oldKey = '22222222-2222-4222-8222-222222222222.jpg';
      const oldUrl = `https://storage.ecimycampus.test/avatars/${oldKey}`;
      await blobStorage.upload({
        container: 'avatars',
        objectKey: oldKey,
        data: Buffer.from('old-avatar-content'),
        contentType: 'image/jpeg',
      });

      const user = buildTestUser({
        id: 'user-photo-cleanup',
        profile: new UserProfile({
          userId: 'user-photo-cleanup',
          fullName: 'Usuario Limpieza Recuperable',
          facultyId: 'fac-sistemas',
          academicProgram: 'Ingeniería de Sistemas',
          interests: [],
          avatarUrl: oldUrl,
          useMicrosoftPhoto: false,
          habeasDataAcceptedAt: new Date(),
        }),
      });
      repository.users.set(user.id!, user);

      // Falla ambos reintentos inmediatos de delete
      vi.spyOn(blobStorage, 'delete').mockRejectedValueOnce(new Error('Azure 503 #1'));
      vi.spyOn(blobStorage, 'delete').mockRejectedValueOnce(new Error('Azure 503 #2'));

      const photoService = new UsersServiceImpl(repository, hasher, logger, {
        imageProcessor,
        blobStorage,
      });

      const newPng = await createRealImageBuffer('png', { width: 48, height: 48 });
      const updated = await photoService.uploadProfilePhoto(
        user.id!,
        { buffer: newPng, declaredMimeType: 'image/png' },
        '10.2.0.5',
      );
      expect(updated.avatarUrl).not.toBe(oldUrl);
      expect(await blobStorage.exists('avatars', oldKey)).toBe(true);
      expect(
        repository.auditLogs.some(
          (l) => l.action === 'MEDIA_BLOB_CLEANUP_PENDING' && l.targetId === `avatars/${oldKey}`,
        ),
      ).toBe(true);

      // Reconciliación posterior elimina el blob huérfano y marca MEDIA_BLOB_CLEANUP_COMPLETED
      const recovery = await photoService.reconcilePendingMediaCleanups(10);
      expect(recovery).toEqual({
        scannedCount: 1,
        cleanedCount: 1,
        remainingFailedCount: 0,
        completed: true,
      });
      expect(await blobStorage.exists('avatars', oldKey)).toBe(false);
      expect(
        repository.auditLogs.some(
          (l) => l.action === 'MEDIA_BLOB_CLEANUP_COMPLETED' && l.targetId === `avatars/${oldKey}`,
        ),
      ).toBe(true);

      // Reconciliación idempotente: la segunda ejecución no reprocesa objetos ya completados
      const secondRecovery = await photoService.reconcilePendingMediaCleanups(10);
      expect(secondRecovery).toEqual({
        scannedCount: 0,
        cleanedCount: 0,
        remainingFailedCount: 0,
        completed: true,
      });

      // Aborta limpiamente ante stopSignal durante shutdown sin iniciar borrados
      const stopController = new AbortController();
      stopController.abort();
      const abortedRecovery = await photoService.reconcilePendingMediaCleanups(10, {
        stopSignal: stopController.signal,
      });
      expect(abortedRecovery).toEqual({
        scannedCount: 0,
        cleanedCount: 0,
        remainingFailedCount: 0,
        completed: false,
        interruptedReason: 'aborted',
      });
    });

    it('serializa cargas concurrentes de foto para el mismo usuario sin dejar blobs huérfanos', async () => {
      const blobStorage = new InMemoryBlobStorageAdapter();
      const photoService = new UsersServiceImpl(repository, hasher, logger, {
        imageProcessor: new SharpImageProcessor(),
        blobStorage,
      });
      const user = buildTestUser({ id: 'user-photo-concurrent' });
      repository.users.set(user.id!, user);

      const imgA = await createRealImageBuffer('png', { width: 32, height: 32 });
      const imgB = await createRealImageBuffer('jpeg', { width: 40, height: 40 });

      const [resA, resB] = await Promise.all([
        photoService.uploadProfilePhoto(user.id!, { buffer: imgA, declaredMimeType: 'image/png' }),
        photoService.uploadProfilePhoto(user.id!, { buffer: imgB, declaredMimeType: 'image/jpeg' }),
      ]);

      const persistedUrl = (await repository.findById(user.id!))?.profile?.avatarUrl;
      expect([resA.avatarUrl, resB.avatarUrl]).toContain(persistedUrl);
      // Solo debe sobrevivir el objeto actualmente referenciado en BD
      expect(blobStorage.objects.size).toBe(1);
    });

    it('rechaza fotos de perfil SVG, MIME falsos o mayores a 2 MB', async () => {
      const blobStorage = new InMemoryBlobStorageAdapter();
      const photoService = new UsersServiceImpl(repository, hasher, logger, {
        imageProcessor: new SharpImageProcessor(),
        blobStorage,
      });
      const user = buildTestUser({ id: 'user-photo-sec' });
      repository.users.set(user.id!, user);

      await expect(
        photoService.uploadProfilePhoto(user.id!, {
          buffer: Buffer.from('<svg><script>alert(1)</script></svg>'),
          declaredMimeType: 'image/png',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        photoService.uploadProfilePhoto(user.id!, {
          buffer: Buffer.alloc(2 * 1024 * 1024 + 1, 0xff),
          declaredMimeType: 'image/jpeg',
        }),
      ).rejects.toThrow(PayloadTooLargeException);

      expect(blobStorage.objects.size).toBe(0);
    });

    it('registra RECONCILE_MEDIA_CLEANUPS en container.ts y coordina ejecución multi-réplica sin duplicados', async () => {
      const container = buildContainer(
        {
          nodeEnv: 'test',
          port: 0,
          databaseUrl: 'postgresql://unused:unused@localhost:6432/unused?pgbouncer=true',
          jwtSecret: 'test_secret_with_more_than_16_chars',
          qrHmacSecret: 'test_qr_hmac_secret_more_than_16_chars',
          corsOrigin: true,
          emailFrom: 'test@ecimycampus.dev',
          outboxWorker: {
            enabled: true,
            pollIntervalMs: 5_000,
            busyPollDelayMs: 250,
            batchSize: 10,
            concurrency: 2,
            leaseDurationMs: 30_000,
            heartbeatIntervalMs: 10_000,
            sendTimeoutMs: 5_000,
            shutdownDrainTimeoutMs: 5_000,
          },
        },
        logger,
      );
      try {
        const scheduler = container.backgroundWorker as InProcessWorkerScheduler;
        expect(scheduler.getRegisteredPeriodicJobNames()).toContain('RECONCILE_MEDIA_CLEANUPS');
      } finally {
        await container.dispose();
      }

      // Simular 2 réplicas compitiendo por el lock persistente del job RECONCILE_MEDIA_CLEANUPS
      const blobStorage = new InMemoryBlobStorageAdapter();
      const orphanKey = '33333333-3333-4333-8333-333333333333.jpg';
      await blobStorage.upload({
        container: 'avatars',
        objectKey: orphanKey,
        data: Buffer.from('orphan-multi-replica'),
        contentType: 'image/jpeg',
      });
      await repository.logAudit({
        actorId: null,
        action: 'MEDIA_BLOB_CLEANUP_PENDING',
        targetEntity: 'MediaBlob',
        targetId: `avatars/${orphanKey}`,
        payload: { container: 'avatars', objectKey: orphanKey, sourceOperation: 'replace_avatar' },
        ipAddress: 'internal',
      });

      const photoService = new UsersServiceImpl(repository, hasher, logger, {
        imageProcessor: new SharpImageProcessor(),
        blobStorage,
      });

      let heldLock: { workerId: string; lockToken: string } | null = null;
      const sharedLockRepo: IBackgroundJobLockRepository = {
        async acquireLock({ workerId }) {
          if (heldLock) return null;
          heldLock = { workerId, lockToken: `tok-${workerId}` };
          return {
            jobName: 'RECONCILE_MEDIA_CLEANUPS',
            lockedBy: workerId,
            lockToken: heldLock.lockToken,
            lockedUntil: new Date(Date.now() + 60_000),
            lastRunAt: null,
          };
        },
        async renewLock({ workerId, lockToken }) {
          return heldLock?.workerId === workerId && heldLock.lockToken === lockToken;
        },
        async releaseLock({ workerId, lockToken }) {
          if (heldLock?.workerId !== workerId || heldLock.lockToken !== lockToken) return false;
          heldLock = null;
          return true;
        },
      };

      let enterGate!: () => void;
      const enteredPromise = new Promise<void>((r) => {
        enterGate = r;
      });
      let releaseGate!: () => void;
      const releasePromise = new Promise<void>((r) => {
        releaseGate = r;
      });

      let invocationCount = 0;
      const makeJobDef = () => [
        {
          jobName: 'RECONCILE_MEDIA_CLEANUPS',
          intervalMs: 5 * 60_000,
          leaseDurationMs: 60_000,
          async run(context: { signal: AbortSignal; stopSignal: AbortSignal }) {
            invocationCount += 1;
            enterGate();
            await releasePromise;
            const res = await photoService.reconcilePendingMediaCleanups(20, {
              signal: context.signal,
              stopSignal: context.stopSignal,
            });
            return { processedCount: res.cleanedCount, completed: res.completed };
          },
        },
      ];

      const replicaA = new PeriodicJobRunnerService(sharedLockRepo, makeJobDef(), { workerId: 'rep-A', logger });
      const replicaB = new PeriodicJobRunnerService(sharedLockRepo, makeJobDef(), { workerId: 'rep-B', logger });

      const runAPromise = replicaA.runDueJobs();
      await enteredPromise;

      // Mientras réplica A retiene el lock, réplica B omite la ejecución (skippedLockBusy = 1)
      const summaryB = await replicaB.runDueJobs();
      expect(summaryB.executed).toBe(0);
      expect(summaryB.skippedLockBusy).toBe(1);
      expect(invocationCount).toBe(1);

      releaseGate();
      const summaryA = await runAPromise;
      expect(summaryA.executed).toBe(1);
      expect(summaryA.results[0]?.processedCount).toBe(1);
      expect(await blobStorage.exists('avatars', orphanKey)).toBe(false);

      // Nueva ejecución forzada no vuelve a procesar el blob ya completado
      const repeatA = await replicaA.runDueJobs({ force: true });
      expect(repeatA.executed).toBe(1);
      expect(repeatA.results[0]?.processedCount).toBe(0);
    });

    it('renueva el lease en ejecuciones prolongadas (> lease inicial), bloquea réplica concurrente y frena al perder lease o en stopSignal', async () => {
      // 1 & 3: Ejecución prolongada (> lease inicial) renueva el lease y mantiene bloqueada a réplica B
      const blobStorage = new InMemoryBlobStorageAdapter();
      const slowKeys = [
        '44444444-4444-4444-8444-444444444401.jpg',
        '44444444-4444-4444-8444-444444444402.jpg',
        '44444444-4444-4444-8444-444444444403.jpg',
      ];
      for (const k of slowKeys) {
        await blobStorage.upload({
          container: 'avatars',
          objectKey: k,
          data: Buffer.from(`slow-${k}`),
          contentType: 'image/jpeg',
        });
        await repository.logAudit({
          actorId: null,
          action: 'MEDIA_BLOB_CLEANUP_PENDING',
          targetEntity: 'MediaBlob',
          targetId: `avatars/${k}`,
          payload: { container: 'avatars', objectKey: k, sourceOperation: 'replace_avatar' },
          ipAddress: 'internal',
        });
      }

      const originalDelete = blobStorage.delete.bind(blobStorage);
      vi.spyOn(blobStorage, 'delete').mockImplementation(async (container, objectKey) => {
        await new Promise((r) => setTimeout(r, 95));
        return originalDelete(container, objectKey);
      });

      const photoService = new UsersServiceImpl(repository, hasher, logger, {
        imageProcessor: new SharpImageProcessor(),
        blobStorage,
      });

      type TimeLockState = { workerId: string; lockToken: string; lockedUntilMs: number; lastRunAt: Date | null } | null;
      let lockState: TimeLockState = null;
      let renewCalls = 0;
      const timeLockRepo: IBackgroundJobLockRepository = {
        async acquireLock({ workerId, leaseDurationMs }) {
          const now = Date.now();
          if (lockState && lockState.lockedUntilMs > now) {
            return null;
          }
          lockState = {
            workerId,
            lockToken: `tok-${workerId}-${now}`,
            lockedUntilMs: now + leaseDurationMs,
            lastRunAt: lockState?.lastRunAt ?? null,
          };
          return {
            jobName: 'RECONCILE_MEDIA_CLEANUPS',
            lockedBy: lockState.workerId,
            lockToken: lockState.lockToken,
            lockedUntil: new Date(lockState.lockedUntilMs),
            lastRunAt: lockState.lastRunAt,
          };
        },
        async renewLock({ workerId, lockToken, leaseDurationMs }) {
          renewCalls += 1;
          const now = Date.now();
          if (!lockState || lockState.workerId !== workerId || lockState.lockToken !== lockToken) {
            return false;
          }
          if (lockState.lockedUntilMs <= now) {
            return false;
          }
          lockState.lockedUntilMs = now + leaseDurationMs;
          return true;
        },
        async releaseLock({ workerId, lockToken, markCompleted }) {
          if (!lockState || lockState.workerId !== workerId || lockState.lockToken !== lockToken) {
            return false;
          }
          const completedAt = markCompleted ? new Date() : lockState.lastRunAt;
          lockState = { ...lockState, lockedUntilMs: 0, lastRunAt: completedAt };
          return true;
        },
      };

      const leaseMs = 150; // ~3 x 95ms = 285ms total > 150ms lease inicial
      const makeDef = () => [
        {
          jobName: 'RECONCILE_MEDIA_CLEANUPS',
          intervalMs: 5 * 60_000,
          leaseDurationMs: leaseMs,
          async run(context: {
            signal: AbortSignal;
            stopSignal: AbortSignal;
            renewLease: () => Promise<boolean>;
          }) {
            const res = await photoService.reconcilePendingMediaCleanups(20, {
              signal: context.signal,
              stopSignal: context.stopSignal,
              renewLease: context.renewLease,
              leaseDurationMs: leaseMs,
            });
            return {
              processedCount: res.cleanedCount,
              completed: res.completed,
              ...(res.interruptedReason ? { interruptedReason: res.interruptedReason } : {}),
            };
          },
        },
      ];

      const runnerA = new PeriodicJobRunnerService(timeLockRepo, makeDef(), { workerId: 'slow-rep-A', logger });
      const runnerB = new PeriodicJobRunnerService(timeLockRepo, makeDef(), { workerId: 'slow-rep-B', logger });

      const promiseA = runnerA.runDueJobs({ force: true });
      // Esperar mas allá del lease inicial (180ms > 150ms): gracias a renewLease(), A sigue dueña y B no puede entrar
      await new Promise((r) => setTimeout(r, 180));
      const concurrentB = await runnerB.runDueJobs({ force: true });
      expect(concurrentB.executed).toBe(0);
      expect(concurrentB.skippedLockBusy).toBe(1);

      const resultA = await promiseA;
      expect(renewCalls).toBeGreaterThanOrEqual(2);
      expect(resultA.executed).toBe(1);
      expect(resultA.results[0]).toMatchObject({ status: 'executed', processedCount: 3 });
      expect(blobStorage.objects.size).toBe(0);
      expect((lockState as TimeLockState)?.lastRunAt).not.toBeNull();

      // 2 & 4: Si renewLease() falla, detiene el procesamiento de nuevos objetos y NO marca como completado
      lockState = null;
      const failKeys = [
        '55555555-5555-4555-8555-555555555501.jpg',
        '55555555-5555-4555-8555-555555555502.jpg',
        '55555555-5555-4555-8555-555555555503.jpg',
      ];
      for (const k of failKeys) {
        await blobStorage.upload({
          container: 'avatars',
          objectKey: k,
          data: Buffer.from(`fail-${k}`),
          contentType: 'image/jpeg',
        });
        await repository.logAudit({
          actorId: null,
          action: 'MEDIA_BLOB_CLEANUP_PENDING',
          targetEntity: 'MediaBlob',
          targetId: `avatars/${k}`,
          payload: { container: 'avatars', objectKey: k, sourceOperation: 'delete_avatar' },
          ipAddress: 'internal',
        });
      }

      const deletedDuringFailRun: string[] = [];
      vi.spyOn(blobStorage, 'delete').mockImplementation(async (container, objectKey) => {
        deletedDuringFailRun.push(objectKey);
        await new Promise((r) => setTimeout(r, 90));
        return originalDelete(container, objectKey);
      });

      const failRenewLockRepo: IBackgroundJobLockRepository = {
        ...timeLockRepo,
        async acquireLock({ workerId, leaseDurationMs }) {
          lockState = {
            workerId,
            lockToken: 'tok-fail-renew',
            lockedUntilMs: Date.now() + leaseDurationMs,
            lastRunAt: null,
          };
          return {
            jobName: 'RECONCILE_MEDIA_CLEANUPS',
            lockedBy: workerId,
            lockToken: 'tok-fail-renew',
            lockedUntil: new Date(lockState.lockedUntilMs),
            lastRunAt: null,
          };
        },
        async renewLock() {
          return false; // Simula pérdida de lease ante PostgreSQL
        },
      };

      const failRunner = new PeriodicJobRunnerService(failRenewLockRepo, makeDef(), {
        workerId: 'lost-rep',
        logger,
      });
      const lostSummary = await failRunner.runDueJobs({ force: true });
      expect(lostSummary.executed).toBe(0);
      expect(lostSummary.interrupted).toBe(1);
      expect(lostSummary.results[0]).toMatchObject({
        status: 'interrupted',
        interruptedReason: 'lease_lost',
      });
      // No procesó todo el lote (se detuvo tras fallar renewLease) y quedaron pendientes intactos
      expect(deletedDuringFailRun.length).toBeLessThan(failKeys.length);
      expect(blobStorage.objects.size).toBeGreaterThanOrEqual(1);
      expect((lockState as TimeLockState)?.lastRunAt).toBeNull();

      // 5: Apagado ordenado (stopSignal) interrumpe procesamiento sin dañar estado del scheduler
      lockState = null;
      const stopController = new AbortController();
      vi.spyOn(blobStorage, 'delete').mockImplementation(async (container, objectKey) => {
        const deleted = await originalDelete(container, objectKey);
        stopController.abort();
        return deleted;
      });
      const healthyRunner = new PeriodicJobRunnerService(timeLockRepo, makeDef(), {
        workerId: 'shutdown-rep',
        logger,
      });
      const shutdownSummary = await healthyRunner.runDueJobs({
        force: true,
        stopSignal: stopController.signal,
      });
      expect(shutdownSummary.executed).toBe(0);
      expect(shutdownSummary.interrupted).toBe(1);
      expect(shutdownSummary.results[0]).toMatchObject({
        status: 'interrupted',
        interruptedReason: 'aborted',
      });

      // Siguiente ciclo sin stopSignal drena los restantes normalmente
      vi.spyOn(blobStorage, 'delete').mockImplementation(originalDelete);
      const resumeSummary = await healthyRunner.runDueJobs({ force: true });
      expect(resumeSummary.executed).toBe(1);
      expect(blobStorage.objects.size).toBe(0);
    });

    it('doble falla en rollback_compensation: propaga error PG, conserva avatar previo, encola fallback en memoria y reconcilia al recuperar PG o Storage', async () => {
      const imageProcessor = new SharpImageProcessor();
      const oldKey = '99999999-9999-4999-8999-999999999999.jpg';
      const oldUrl = `https://storage.ecimycampus.test/avatars/${oldKey}`;

      // Escenario A: Storage se recupera mientras PostgreSQL aún falla en findPendingMediaBlobCleanups
      {
        const blobStorage = new InMemoryBlobStorageAdapter();
        await blobStorage.upload({
          container: 'avatars',
          objectKey: oldKey,
          data: Buffer.from('previous-avatar-a'),
          contentType: 'image/jpeg',
        });
        const user = buildTestUser({
          id: 'user-double-fail-a',
          profile: new UserProfile({
            userId: 'user-double-fail-a',
            fullName: 'Usuario Doble Falla A',
            facultyId: 'fac-sistemas',
            academicProgram: 'Ingeniería de Sistemas',
            interests: [],
            avatarUrl: oldUrl,
            useMicrosoftPhoto: false,
            habeasDataAcceptedAt: new Date(),
          }),
        });
        repository.users.set(user.id!, user);

        const photoService = new UsersServiceImpl(repository, hasher, logger, {
          imageProcessor,
          blobStorage,
        });

        vi.spyOn(repository, 'updateProfileAvatar').mockRejectedValueOnce(new Error('PG connection lost'));
        vi.spyOn(blobStorage, 'delete')
          .mockRejectedValueOnce(new Error('Storage 503 #1'))
          .mockRejectedValueOnce(new Error('Storage 503 #2'));
        vi.spyOn(repository, 'logAudit').mockRejectedValueOnce(new Error('PG audit unavailable'));
        const errorSpy = vi.spyOn(logger, 'error');

        const newPng = await createRealImageBuffer('png', { width: 48, height: 48 });
        await expect(
          photoService.uploadProfilePhoto(user.id!, { buffer: newPng, declaredMimeType: 'image/png' }, '10.9.0.1'),
        ).rejects.toThrow('PG connection lost');

        expect((await repository.findById(user.id!))?.profile?.avatarUrl).toBe(oldUrl);
        expect(photoService.getPendingInMemoryCleanupCount()).toBe(1);
        expect(blobStorage.objects.size).toBe(2);
        expect(errorSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sourceOperation: 'rollback_compensation',
            traceabilityState: 'unpersisted_in_memory_fallback',
            recoverableOnRestart: false,
          }),
          expect.any(String),
        );

        // Storage se recupera aunque PostgreSQL sigue caído para lecturas y auditoría
        vi.spyOn(repository, 'findPendingMediaBlobCleanups').mockRejectedValueOnce(new Error('PG still down'));
        vi.spyOn(repository, 'logAudit').mockRejectedValueOnce(new Error('PG audit still down'));
        const recovery = await photoService.reconcilePendingMediaCleanups(10);
        expect(recovery).toEqual({
          scannedCount: 1,
          cleanedCount: 1,
          remainingFailedCount: 0,
          completed: true,
        });
        expect(photoService.getPendingInMemoryCleanupCount()).toBe(0);
        expect(blobStorage.objects.size).toBe(1);
        expect(await blobStorage.exists('avatars', oldKey)).toBe(true);
      }

      // Escenario B: PostgreSQL se recupera antes que Storage -> promueve marcador a durable PENDING y luego limpia
      {
        const blobStorage = new InMemoryBlobStorageAdapter();
        await blobStorage.upload({
          container: 'avatars',
          objectKey: oldKey,
          data: Buffer.from('previous-avatar-b'),
          contentType: 'image/jpeg',
        });
        const user = buildTestUser({
          id: 'user-double-fail-b',
          profile: new UserProfile({
            userId: 'user-double-fail-b',
            fullName: 'Usuario Doble Falla B',
            facultyId: 'fac-sistemas',
            academicProgram: 'Ingeniería de Sistemas',
            interests: [],
            avatarUrl: oldUrl,
            useMicrosoftPhoto: false,
            habeasDataAcceptedAt: new Date(),
          }),
        });
        repository.users.set(user.id!, user);

        const photoService = new UsersServiceImpl(repository, hasher, logger, {
          imageProcessor,
          blobStorage,
        });

        vi.spyOn(repository, 'updateProfileAvatar').mockRejectedValueOnce(new Error('PG connection lost'));
        vi.spyOn(blobStorage, 'delete')
          .mockRejectedValueOnce(new Error('Storage 503 #1'))
          .mockRejectedValueOnce(new Error('Storage 503 #2'));
        vi.spyOn(repository, 'logAudit').mockRejectedValueOnce(new Error('PG audit unavailable'));

        const newPng = await createRealImageBuffer('png', { width: 48, height: 48 });
        await expect(
          photoService.uploadProfilePhoto(user.id!, { buffer: newPng, declaredMimeType: 'image/png' }, '10.9.0.2'),
        ).rejects.toThrow('PG connection lost');
        expect(photoService.getPendingInMemoryCleanupCount()).toBe(1);

        // PG se recupera, pero Storage sigue fallando: debe promover a MEDIA_BLOB_CLEANUP_PENDING durable
        vi.spyOn(blobStorage, 'delete').mockRejectedValueOnce(new Error('Storage still 503'));
        const promoteRun = await photoService.reconcilePendingMediaCleanups(10);
        expect(promoteRun).toEqual({
          scannedCount: 1,
          cleanedCount: 0,
          remainingFailedCount: 1,
          completed: true,
        });
        expect(photoService.getPendingInMemoryCleanupCount()).toBe(0);
        const promotedPending = repository.auditLogs.find(
          (l) =>
            l.action === 'MEDIA_BLOB_CLEANUP_PENDING' &&
            l.actorId === null &&
            l.payload?.['sourceOperation'] === 'rollback_compensation',
        );
        expect(promotedPending).toBeDefined();

        // Storage se recupera en el siguiente ciclo: elimina definitivamente desde el registro durable
        const finalRun = await photoService.reconcilePendingMediaCleanups(10);
        expect(finalRun).toEqual({
          scannedCount: 1,
          cleanedCount: 1,
          remainingFailedCount: 0,
          completed: true,
        });
        expect(blobStorage.objects.size).toBe(1);
        expect(await blobStorage.exists('avatars', oldKey)).toBe(true);
      }
    });

    it('con unitOfWork transaccional: pre-persiste MEDIA_BLOB_CLEANUP_PENDING en la misma tx, revierte si falla y tolera falla post-commit sin inconsistencia', async () => {
      const imageProcessor = new SharpImageProcessor();
      const blobStorage = new InMemoryBlobStorageAdapter();
      const oldKey = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg';
      const oldUrl = `https://storage.ecimycampus.test/avatars/${oldKey}`;
      await blobStorage.upload({
        container: 'avatars',
        objectKey: oldKey,
        data: Buffer.from('tx-previous-avatar'),
        contentType: 'image/jpeg',
      });

      const user = buildTestUser({
        id: 'user-tx-photo',
        profile: new UserProfile({
          userId: 'user-tx-photo',
          fullName: 'Usuario Tx Foto',
          facultyId: 'fac-sistemas',
          academicProgram: 'Ingeniería de Sistemas',
          interests: [],
          avatarUrl: oldUrl,
          useMicrosoftPhoto: false,
          habeasDataAcceptedAt: new Date(),
        }),
      });
      repository.users.set(user.id!, user);

      const transactionalUnitOfWork: IUnitOfWork = {
        execute: async <T>(work: (tx: TransactionContext) => Promise<T>): Promise<T> => {
          const snapshotUsers = new Map(
            [...repository.users.entries()].map(([id, entry]) => [
              id,
              new User({
                ...entry,
                profile: entry.profile ? new UserProfile({ ...entry.profile }) : undefined,
              }),
            ]),
          );
          const snapshotAuditsLength = repository.auditLogs.length;
          try {
            return await work({} as TransactionContext);
          } catch (error) {
            repository.users.clear();
            for (const [id, entry] of snapshotUsers.entries()) {
              repository.users.set(id, entry);
            }
            repository.auditLogs.splice(snapshotAuditsLength);
            throw error;
          }
        },
      };

      const photoService = new UsersServiceImpl(repository, hasher, logger, {
        imageProcessor,
        blobStorage,
        unitOfWork: transactionalUnitOfWork,
      });

      // 1) Si falla logAudit('MEDIA_BLOB_CLEANUP_PENDING') dentro de tx, revierte avatarUrl y compensa el nuevo blob
      const origLogAudit = repository.logAudit.bind(repository);
      vi.spyOn(repository, 'logAudit').mockImplementation(async (entry) => {
        if (entry.action === 'MEDIA_BLOB_CLEANUP_PENDING') {
          throw new Error('PG audit insert failed inside tx');
        }
        return origLogAudit(entry);
      });

      const failedPng = await createRealImageBuffer('png', { width: 48, height: 48 });
      await expect(
        photoService.uploadProfilePhoto(user.id!, { buffer: failedPng, declaredMimeType: 'image/png' }, '10.9.1.1'),
      ).rejects.toThrow('PG audit insert failed inside tx');

      expect((await repository.findById(user.id!))?.profile?.avatarUrl).toBe(oldUrl);
      expect(await blobStorage.exists('avatars', oldKey)).toBe(true);
      expect(blobStorage.objects.size).toBe(1);
      expect(repository.auditLogs).toHaveLength(0);

      // 2) En DELETE, si falla MEDIA_BLOB_CLEANUP_PENDING en tx también revierte avatarUrl intacto
      await expect(photoService.deleteProfilePhoto(user.id!, '10.9.1.2')).rejects.toThrow(
        'PG audit insert failed inside tx',
      );
      expect((await repository.findById(user.id!))?.profile?.avatarUrl).toBe(oldUrl);
      expect(await blobStorage.exists('avatars', oldKey)).toBe(true);

      // 3) Si tx hace commit (PENDING durable ya en PG), borra blob en Storage y falla audit COMPLETED post-commit:
      // no falla el request ni deja estado inconsistente; reconciliador cierra el PENDING idempotente
      vi.spyOn(repository, 'logAudit').mockImplementation(async (entry) => {
        if (entry.action === 'MEDIA_BLOB_CLEANUP_COMPLETED') {
          throw new Error('Transient PG drop after commit');
        }
        return origLogAudit(entry);
      });

      const secondPng = await createRealImageBuffer('png', { width: 48, height: 48 });
      const updated = await photoService.uploadProfilePhoto(
        user.id!,
        { buffer: secondPng, declaredMimeType: 'image/png' },
        '10.9.1.3',
      );
      expect(updated.avatarUrl).not.toBe(oldUrl);
      expect(await blobStorage.exists('avatars', oldKey)).toBe(false);
      expect(repository.auditLogs.some((l) => l.action === 'MEDIA_BLOB_CLEANUP_PENDING')).toBe(true);
      expect(repository.auditLogs.some((l) => l.action === 'MEDIA_BLOB_CLEANUP_COMPLETED')).toBe(false);

      vi.spyOn(repository, 'logAudit').mockImplementation(origLogAudit);
      const idempotentClose = await photoService.reconcilePendingMediaCleanups(10);
      expect(idempotentClose).toEqual({
        scannedCount: 1,
        cleanedCount: 1,
        remainingFailedCount: 0,
        completed: true,
      });
    });

    it('sin unitOfWork: lanza BadGatewayException si fallan tanto Storage como persistencia de MEDIA_BLOB_CLEANUP_PENDING y no oculta la falla', async () => {
      const imageProcessor = new SharpImageProcessor();
      const blobStorage = new InMemoryBlobStorageAdapter();
      const oldKey = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jpg';
      const oldUrl = `https://storage.ecimycampus.test/avatars/${oldKey}`;
      await blobStorage.upload({
        container: 'avatars',
        objectKey: oldKey,
        data: Buffer.from('non-tx-avatar'),
        contentType: 'image/jpeg',
      });

      const user = buildTestUser({
        id: 'user-non-tx-double-fail',
        profile: new UserProfile({
          userId: 'user-non-tx-double-fail',
          fullName: 'Usuario NoTx Doble Falla',
          facultyId: 'fac-sistemas',
          academicProgram: 'Ingeniería de Sistemas',
          interests: [],
          avatarUrl: oldUrl,
          useMicrosoftPhoto: false,
          habeasDataAcceptedAt: new Date(),
        }),
      });
      repository.users.set(user.id!, user);

      const photoService = new UsersServiceImpl(repository, hasher, logger, {
        imageProcessor,
        blobStorage,
      });

      const origLogAudit = repository.logAudit.bind(repository);
      vi.spyOn(blobStorage, 'delete')
        .mockRejectedValueOnce(new Error('Storage outage #1'))
        .mockRejectedValueOnce(new Error('Storage outage #2'));
      vi.spyOn(repository, 'logAudit').mockImplementation(async (entry) => {
        if (entry.action === 'MEDIA_BLOB_CLEANUP_PENDING') {
          throw new Error('PG audit insert outage');
        }
        return origLogAudit(entry);
      });

      await expect(photoService.deleteProfilePhoto(user.id!, '10.9.2.1')).rejects.toThrow(BadGatewayException);
      expect((await repository.findById(user.id!))?.profile?.avatarUrl).toBeNull();
      expect(photoService.getPendingInMemoryCleanupCount()).toBe(1);

      vi.spyOn(blobStorage, 'delete').mockImplementation(
        InMemoryBlobStorageAdapter.prototype.delete.bind(blobStorage),
      );
      vi.spyOn(repository, 'logAudit').mockImplementation(origLogAudit);
      const cleanup = await photoService.reconcilePendingMediaCleanups(10);
      expect(cleanup).toEqual({
        scannedCount: 1,
        cleanedCount: 1,
        remainingFailedCount: 0,
        completed: true,
      });
      expect(photoService.getPendingInMemoryCleanupCount()).toBe(0);
      expect(await blobStorage.exists('avatars', oldKey)).toBe(false);
    });

    it('cola llena a 500 elementos: rechaza el 501 sin evictar previos, soporta fallos simultáneos y recupera vía RECONCILE_MEDIA_CLEANUPS', async () => {
      const fastImageProcessor = createFastPngProcessor();
      const blobStorage = new InMemoryBlobStorageAdapter();
      const existingKey = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc.jpg';
      const existingUrl = `https://storage.ecimycampus.test/avatars/${existingKey}`;
      await blobStorage.upload({
        container: 'avatars',
        objectKey: existingKey,
        data: Buffer.from('preserved-avatar'),
        contentType: 'image/jpeg',
      });

      const user = buildTestUser({
        id: 'user-queue-500',
        profile: new UserProfile({
          userId: 'user-queue-500',
          fullName: 'Usuario Cola 500',
          facultyId: 'fac-sistemas',
          academicProgram: 'Ingeniería de Sistemas',
          interests: [],
          avatarUrl: existingUrl,
          useMicrosoftPhoto: false,
          habeasDataAcceptedAt: new Date(),
        }),
      });
      repository.users.set(user.id!, user);

      const photoService = new UsersServiceImpl(repository, hasher, logger, {
        imageProcessor: fastImageProcessor,
        blobStorage,
      });

      const origUpdate = repository.updateProfileAvatar.bind(repository);
      const origDelete = InMemoryBlobStorageAdapter.prototype.delete.bind(blobStorage);
      const origLogAudit = repository.logAudit.bind(repository);

      vi.spyOn(repository, 'updateProfileAvatar').mockRejectedValue(new Error('PG unavailable'));
      vi.spyOn(blobStorage, 'delete').mockRejectedValue(new Error('Storage 503'));
      vi.spyOn(repository, 'logAudit').mockRejectedValue(new Error('PG audit unavailable'));

      const payloadBuffer = Buffer.from('fake-img');
      for (let i = 0; i < 500; i += 1) {
        await expect(
          photoService.uploadProfilePhoto(
            user.id!,
            { buffer: payloadBuffer, declaredMimeType: 'image/png' },
            '10.10.0.1',
          ),
        ).rejects.toThrow('PG unavailable');
      }

      expect(photoService.getPendingInMemoryCleanupCount()).toBe(500);
      expect(photoService.getPendingInMemoryCleanupCapacity()).toEqual({
        size: 500,
        reserved: 0,
        max: 500,
      });
      const expectedOrphanKeys = [...blobStorage.objects.keys()].filter((k) => k !== `avatars/${existingKey}`);
      expect(expectedOrphanKeys).toHaveLength(500);

      // Intento 501 (upload) con cola llena y fallo simultáneo de Storage y PG -> backpressure inmediato sin subir ni evictar
      const uploadSpy = vi.spyOn(blobStorage, 'upload');
      const uploadCallsBefore501 = uploadSpy.mock.calls.length;
      await expect(
        photoService.uploadProfilePhoto(
          user.id!,
          { buffer: payloadBuffer, declaredMimeType: 'image/png' },
          '10.10.0.2',
        ),
      ).rejects.toThrow(BadGatewayException);
      expect(uploadSpy.mock.calls.length).toBe(uploadCallsBefore501);
      expect((await repository.findById(user.id!))?.profile?.avatarUrl).toBe(existingUrl);
      expect(photoService.getPendingInMemoryCleanupCount()).toBe(500);
      for (const orphanKey of expectedOrphanKeys) {
        expect(blobStorage.objects.has(orphanKey)).toBe(true);
      }

      // Intento 501 (delete sin unitOfWork) con cola llena -> también rechaza antes de alterar avatarUrl
      await expect(photoService.deleteProfilePhoto(user.id!, '10.10.0.3')).rejects.toThrow(BadGatewayException);
      expect((await repository.findById(user.id!))?.profile?.avatarUrl).toBe(existingUrl);
      expect(photoService.getPendingInMemoryCleanupCount()).toBe(500);

      // Si RECONCILE_MEDIA_CLEANUPS corre mientras AMBOS siguen caídos -> no marca ninguno como recuperado ni borra cola
      vi.spyOn(repository, 'findPendingMediaBlobCleanups').mockRejectedValueOnce(new Error('PG read down'));
      const bothDownReconcile = await photoService.reconcilePendingMediaCleanups(100);
      expect(bothDownReconcile).toEqual({
        scannedCount: 100,
        cleanedCount: 0,
        remainingFailedCount: 100,
        completed: true,
      });
      expect(photoService.getPendingInMemoryCleanupCount()).toBe(500);

      // PG se recupera primero (Storage aún falla) -> primer ciclo promueve 100 a durable PENDING y libera 100 cupos
      vi.spyOn(repository, 'updateProfileAvatar').mockImplementation(origUpdate);
      vi.spyOn(repository, 'logAudit').mockImplementation(origLogAudit);
      const firstPromote = await photoService.reconcilePendingMediaCleanups(100);
      expect(firstPromote).toEqual({
        scannedCount: 100,
        cleanedCount: 0,
        remainingFailedCount: 100,
        completed: true,
      });
      expect(photoService.getPendingInMemoryCleanupCount()).toBe(400);

      // Al liberarse espacio con PG sano y Storage sano, nuevas operaciones multimedia vuelven a aceptarse
      vi.spyOn(blobStorage, 'delete').mockImplementation(origDelete);
      const recoveredUpload = await photoService.uploadProfilePhoto(
        user.id!,
        { buffer: payloadBuffer, declaredMimeType: 'image/png' },
        '10.10.0.4',
      );
      expect(recoveredUpload.avatarUrl).not.toBe(existingUrl);

      // Volvemos a fallar delete temporalmente para completar la promoción de los 400 volátiles restantes y verificar preservación total
      vi.spyOn(blobStorage, 'delete').mockRejectedValue(new Error('Storage temporary blip'));
      for (let round = 0; round < 4; round += 1) {
        const res = await photoService.reconcilePendingMediaCleanups(100);
        expect(res.remainingFailedCount).toBe(100);
      }
      expect(photoService.getPendingInMemoryCleanupCount()).toBe(0);
      const durableTargets = new Set(
        repository.auditLogs.filter((l) => l.action === 'MEDIA_BLOB_CLEANUP_PENDING').map((l) => l.targetId),
      );
      for (const orphanKey of expectedOrphanKeys) {
        expect(durableTargets.has(orphanKey)).toBe(true);
      }

      // Cuando Storage se recupera, RECONCILE_MEDIA_CLEANUPS elimina físicamente los 500 huérfanos
      vi.spyOn(blobStorage, 'delete').mockImplementation(origDelete);
      for (let round = 0; round < 5; round += 1) {
        const res = await photoService.reconcilePendingMediaCleanups(100);
        expect(res).toEqual({
          scannedCount: 100,
          cleanedCount: 100,
          remainingFailedCount: 0,
          completed: true,
        });
      }
      for (const orphanKey of expectedOrphanKeys) {
        expect(blobStorage.objects.has(orphanKey)).toBe(false);
      }
    });

    it('concurrencia sobre el último espacio (499 -> 500): solo 1 operación in-flight reserva el cupo y las restantes fallan sin subir blobs', async () => {
      const fastImageProcessor = createFastPngProcessor();
      const blobStorage = new InMemoryBlobStorageAdapter();
      const baseKey = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd.jpg';
      const baseUrl = `https://storage.ecimycampus.test/avatars/${baseKey}`;
      await blobStorage.upload({
        container: 'avatars',
        objectKey: baseKey,
        data: Buffer.from('base-avatar'),
        contentType: 'image/jpeg',
      });

      const user = buildTestUser({
        id: 'user-race-499',
        profile: new UserProfile({
          userId: 'user-race-499',
          fullName: 'Usuario Carrera 499',
          facultyId: 'fac-sistemas',
          academicProgram: 'Ingeniería de Sistemas',
          interests: [],
          avatarUrl: baseUrl,
          useMicrosoftPhoto: false,
          habeasDataAcceptedAt: new Date(),
        }),
      });
      repository.users.set(user.id!, user);

      const photoService = new UsersServiceImpl(repository, hasher, logger, {
        imageProcessor: fastImageProcessor,
        blobStorage,
      });

      const origUpdate = repository.updateProfileAvatar.bind(repository);
      const origDelete = InMemoryBlobStorageAdapter.prototype.delete.bind(blobStorage);
      const origUpload = InMemoryBlobStorageAdapter.prototype.upload.bind(blobStorage);
      const origLogAudit = repository.logAudit.bind(repository);

      vi.spyOn(repository, 'updateProfileAvatar').mockRejectedValue(new Error('PG outage'));
      vi.spyOn(blobStorage, 'delete').mockRejectedValue(new Error('Storage outage'));
      vi.spyOn(repository, 'logAudit').mockRejectedValue(new Error('PG audit outage'));

      for (let i = 0; i < 499; i += 1) {
        await expect(
          photoService.uploadProfilePhoto(user.id!, { buffer: Buffer.from('img'), declaredMimeType: 'image/png' }),
        ).rejects.toThrow('PG outage');
      }
      expect(photoService.getPendingInMemoryCleanupCount()).toBe(499);
      const prior499Keys = [...blobStorage.objects.keys()].filter((k) => k !== `avatars/${baseKey}`);

      // Pausamos upload en vuelo para forzar contención exacta sobre el cupo #500
      let releaseFirstUpload!: () => void;
      const firstUploadGate = new Promise<void>((res) => {
        releaseFirstUpload = res;
      });
      let markUploadEntered!: () => void;
      const uploadEnteredPromise = new Promise<void>((res) => {
        markUploadEntered = res;
      });
      const uploadSpy = vi.spyOn(blobStorage, 'upload').mockImplementation(async (args) => {
        markUploadEntered();
        await firstUploadGate;
        return origUpload(args);
      });

      const concurrentCalls = [
        photoService.uploadProfilePhoto(user.id!, { buffer: Buffer.from('race-1'), declaredMimeType: 'image/png' }),
        photoService.uploadProfilePhoto(user.id!, { buffer: Buffer.from('race-2'), declaredMimeType: 'image/png' }),
        photoService.uploadProfilePhoto(user.id!, { buffer: Buffer.from('race-3'), declaredMimeType: 'image/png' }),
        photoService.uploadProfilePhoto(user.id!, { buffer: Buffer.from('race-4'), declaredMimeType: 'image/png' }),
      ];

      await uploadEnteredPromise;
      // Mientras el ganador está subiendo el blob, la reserva atómica bloquea los otros 3 intentos concurrentes
      expect(photoService.getPendingInMemoryCleanupCapacity()).toEqual({
        size: 499,
        reserved: 1,
        max: 500,
      });
      expect(uploadSpy).toHaveBeenCalledTimes(1);

      releaseFirstUpload();
      const settled = await Promise.allSettled(concurrentCalls);

      const rejectedWithBackpressure = settled.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected' && r.reason instanceof BadGatewayException,
      );
      const rejectedWithPgOutage = settled.filter(
        (r): r is PromiseRejectedResult =>
          r.status === 'rejected' && r.reason instanceof Error && r.reason.message === 'PG outage',
      );
      expect(rejectedWithBackpressure).toHaveLength(3);
      expect(rejectedWithPgOutage).toHaveLength(1);
      expect(uploadSpy).toHaveBeenCalledTimes(1);
      expect(photoService.getPendingInMemoryCleanupCapacity()).toEqual({
        size: 500,
        reserved: 0,
        max: 500,
      });
      for (const k of prior499Keys) {
        expect(blobStorage.objects.has(k)).toBe(true);
      }

      // Recuperación cuando Storage vuelve antes que PG (PG read + audit siguen fallando) drena los 500 blobs
      vi.spyOn(blobStorage, 'upload').mockImplementation(origUpload);
      vi.spyOn(blobStorage, 'delete').mockImplementation(origDelete);
      vi.spyOn(repository, 'findPendingMediaBlobCleanups').mockRejectedValue(new Error('PG read still down'));
      for (let round = 0; round < 5; round += 1) {
        const res = await photoService.reconcilePendingMediaCleanups(100);
        expect(res).toEqual({
          scannedCount: 100,
          cleanedCount: 100,
          remainingFailedCount: 0,
          completed: true,
        });
      }
      expect(photoService.getPendingInMemoryCleanupCount()).toBe(0);
      expect(blobStorage.objects.size).toBe(1);
      expect(await blobStorage.exists('avatars', baseKey)).toBe(true);

      // Verificamos también que una operación exitosa no deja reservas filtradas (release en finally)
      vi.spyOn(repository, 'updateProfileAvatar').mockImplementation(origUpdate);
      vi.spyOn(repository, 'logAudit').mockImplementation(origLogAudit);
      await photoService.uploadProfilePhoto(user.id!, { buffer: Buffer.from('healthy'), declaredMimeType: 'image/png' });
      expect(photoService.getPendingInMemoryCleanupCapacity()).toEqual({
        size: 0,
        reserved: 0,
        max: 500,
      });
    });

    it('RECONCILE_MEDIA_CLEANUPS prioriza entradas volátiles para evitar inanición ante backlog en PostgreSQL', async () => {
      const fastImageProcessor = createFastPngProcessor();
      const blobStorage = new InMemoryBlobStorageAdapter();
      const user = buildTestUser({
        id: 'user-priority-reconcile',
        profile: new UserProfile({
          userId: 'user-priority-reconcile',
          fullName: 'Usuario Prioridad Reconciliación',
          facultyId: 'fac-sistemas',
          academicProgram: 'Ingeniería de Sistemas',
          interests: [],
          avatarUrl: null,
          useMicrosoftPhoto: true,
          habeasDataAcceptedAt: new Date(),
        }),
      });
      repository.users.set(user.id!, user);

      const photoService = new UsersServiceImpl(repository, hasher, logger, {
        imageProcessor: fastImageProcessor,
        blobStorage,
      });

      const origUpdate = repository.updateProfileAvatar.bind(repository);
      const origDelete = InMemoryBlobStorageAdapter.prototype.delete.bind(blobStorage);
      const origLogAudit = repository.logAudit.bind(repository);

      // Insertamos 3 entradas volátiles en memoria
      vi.spyOn(repository, 'updateProfileAvatar').mockRejectedValue(new Error('PG blip'));
      vi.spyOn(blobStorage, 'delete').mockRejectedValue(new Error('Storage blip'));
      vi.spyOn(repository, 'logAudit').mockRejectedValue(new Error('Audit blip'));
      for (let i = 0; i < 3; i += 1) {
        await expect(
          photoService.uploadProfilePhoto(user.id!, { buffer: Buffer.from('v'), declaredMimeType: 'image/png' }),
        ).rejects.toThrow('PG blip');
      }
      expect(photoService.getPendingInMemoryCleanupCount()).toBe(3);

      // Insertamos un backlog de 20 pendientes previos en PostgreSQL (límite por defecto = 20)
      vi.spyOn(repository, 'updateProfileAvatar').mockImplementation(origUpdate);
      vi.spyOn(repository, 'logAudit').mockImplementation(origLogAudit);
      for (let i = 0; i < 20; i += 1) {
        const key = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}.png`;
        await blobStorage.upload({
          container: 'avatars',
          objectKey: key,
          data: Buffer.from('db-backlog'),
          contentType: 'image/png',
        });
        await repository.logAudit({
          actorId: user.id!,
          action: 'MEDIA_BLOB_CLEANUP_PENDING',
          targetEntity: 'MediaBlob',
          targetId: `avatars/${key}`,
          payload: {
            container: 'avatars',
            objectKey: key,
            sourceOperation: 'replace_avatar',
          },
          ipAddress: '10.0.0.1',
        });
      }

      // Un solo ciclo con batch = 20 debe drenar los 3 volátiles primero + 17 de PG sin dejar en memoria
      vi.spyOn(blobStorage, 'delete').mockImplementation(origDelete);
      const runSummary = await photoService.reconcilePendingMediaCleanups(20);
      expect(runSummary).toEqual({
        scannedCount: 20,
        cleanedCount: 20,
        remainingFailedCount: 0,
        completed: true,
      });
      expect(photoService.getPendingInMemoryCleanupCount()).toBe(0);
    });
  });
});

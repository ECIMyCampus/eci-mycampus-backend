import { beforeEach, describe, expect, it } from 'vitest';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
} from '../../../src/shared/errors/app.exception';
import { EventValidatorImpl } from '../../../src/modules/events/validators/impl/event.validator.impl';
import {
  buildActor,
  buildEvent,
  EVENT_ID,
  InMemoryRegistrationRepository,
  InMemoryReportRepository,
  NOW,
} from '../support/fixtures';

describe('EventValidatorImpl', () => {
  let registrations: InMemoryRegistrationRepository;
  let reports: InMemoryReportRepository;
  let validator: EventValidatorImpl;

  beforeEach(() => {
    registrations = new InMemoryRegistrationRepository();
    reports = new InMemoryReportRepository();
    validator = new EventValidatorImpl(registrations, reports);
  });

  describe('validateNewEvent', () => {
    it('RF-EVT-01 - rechaza un evento cuya fecha de fin no es posterior al inicio', () => {
      // Arrange
      const event = buildEvent({ endTime: new Date('2026-11-12T14:00:00.000Z') });
      // Act + Assert
      expect(() => validator.validateNewEvent(event, NOW)).toThrow(BusinessRuleException);
    });

    it('rechaza un evento que ya finalizó', () => {
      // Arrange
      const event = buildEvent({
        startTime: new Date('2026-11-01T10:00:00.000Z'),
        endTime: new Date('2026-11-01T12:00:00.000Z'),
      });
      // Act + Assert
      expect(() => validator.validateNewEvent(event, NOW)).toThrow('No se puede crear un evento que ya finalizó.');
    });

    it('exige facultyId para eventos exclusivos de facultad', () => {
      // Arrange
      const event = buildEvent({ accessType: 'EXCLUSIVO_FACULTAD', facultyId: null });
      // Act + Assert
      expect(() => validator.validateNewEvent(event, NOW)).toThrow(BusinessRuleException);
    });

    it('no permite cupo máximo en eventos de acceso libre sin inscripción', () => {
      // Arrange
      const event = buildEvent({ requiresRegistration: false, maxCapacity: 30 });
      // Act + Assert
      expect(() => validator.validateNewEvent(event, NOW)).toThrow(BusinessRuleException);
    });

    it('acepta un evento válido', () => {
      // Arrange
      const event = buildEvent();
      // Act + Assert
      expect(() => validator.validateNewEvent(event, NOW)).not.toThrow();
    });
  });

  describe('validateCanRegister', () => {
    it('RF-INS-01 - rechaza inscripción a eventos que no la requieren', async () => {
      // Arrange
      const event = buildEvent({ requiresRegistration: false, maxCapacity: null });
      // Act + Assert
      await expect(validator.validateCanRegister(event, buildActor(), NOW)).rejects.toThrow(BusinessRuleException);
    });

    it('rechaza inscripción de otra facultad a un evento exclusivo', async () => {
      // Arrange
      const event = buildEvent({ accessType: 'EXCLUSIVO_FACULTAD', facultyId: 'fac-sistemas' });
      const attendee = buildActor({ facultyId: 'fac-civil' });
      // Act + Assert
      await expect(validator.validateCanRegister(event, attendee, NOW)).rejects.toThrow(BusinessRuleException);
    });

    it('RN-005 - responde 409 si el usuario ya tiene inscripción confirmada', async () => {
      // Arrange
      const attendee = buildActor();
      await registrations.reserveSeat(EVENT_ID, attendee.id, false);
      // Act + Assert
      await expect(validator.validateCanRegister(buildEvent(), attendee, NOW)).rejects.toThrow(ConflictException);
    });
  });

  describe('validateCanReport', () => {
    it('impide que el organizador denuncie su propio evento', async () => {
      // Arrange
      const organizer = buildActor({ id: 'organizer-1' });
      // Act + Assert
      await expect(validator.validateCanReport(buildEvent(), organizer)).rejects.toThrow(BusinessRuleException);
    });

    it('responde 409 ante una denuncia duplicada', async () => {
      // Arrange
      const reporter = buildActor();
      await reports.create({
        eventId: EVENT_ID,
        reporterUserId: reporter.id,
        reason: 'SPAM_O_DUPLICADO',
        description: null,
        status: 'RECIBIDO',
      });
      // Act + Assert
      await expect(validator.validateCanReport(buildEvent(), reporter)).rejects.toThrow(ConflictException);
    });

    it('responde 400 ante motivo fuera de catálogo o OTRO sin descripción mínima de 10 caracteres', async () => {
      const reporter = buildActor();
      const baseReport = {
        eventId: EVENT_ID,
        reporterUserId: reporter.id,
        status: 'RECIBIDO' as const,
      };
      await expect(
        validator.validateCanReport(buildEvent(), reporter, {
          ...baseReport,
          reason: 'MOTIVO_LIBRE' as unknown as 'OTRO',
          description: null,
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        validator.validateCanReport(buildEvent(), reporter, {
          ...baseReport,
          reason: 'OTRO',
          description: 'Corto',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        validator.validateCanReport(buildEvent(), reporter, {
          ...baseReport,
          reason: 'OTRO',
          description: 'x'.repeat(501),
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        validator.validateCanReport(buildEvent(), reporter, {
          ...baseReport,
          reason: 'OTRO',
          description: 'Descripción detallada del incumplimiento',
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe('validateDuplicateDates', () => {
    it('exige estrictamente endsAt > startsAt > now', () => {
      const futureStart = new Date(NOW.getTime() + 60 * 60 * 1000);
      const futureEnd = new Date(NOW.getTime() + 2 * 60 * 60 * 1000);
      expect(() => validator.validateDuplicateDates(futureStart, futureEnd, NOW)).not.toThrow();

      expect(() => validator.validateDuplicateDates(NOW, futureEnd, NOW)).toThrow(BusinessRuleException);
      expect(() =>
        validator.validateDuplicateDates(new Date(NOW.getTime() - 1000), futureEnd, NOW),
      ).toThrow(BusinessRuleException);
      expect(() => validator.validateDuplicateDates(futureStart, futureStart, NOW)).toThrow(
        BusinessRuleException,
      );
    });
  });

  describe('validateCanCancel', () => {
    it('permite cancelar exclusivamente al propietario del evento', () => {
      // Arrange
      const event = buildEvent();
      // Act + Assert
      expect(() => validator.validateCanCancel(event, buildActor({ id: 'organizer-1' }))).not.toThrow();
    });

    it('responde 403 a terceros no propietarios aunque tengan APROBADOR, ADMINISTRADOR o PUBLICADOR', () => {
      const event = buildEvent();
      expect(() => validator.validateCanCancel(event, buildActor())).toThrow(ForbiddenException);
      expect(() => validator.validateCanCancel(event, buildActor({ role: 'MODERADOR', permissions: ['APROBADOR'] }))).toThrow(
        ForbiddenException,
      );
      expect(() =>
        validator.validateCanCancel(event, buildActor({ role: 'ADMIN', permissions: ['ADMINISTRADOR'] })),
      ).toThrow(ForbiddenException);
      expect(() =>
        validator.validateCanCancel(event, buildActor({ role: 'DOCENTE', permissions: ['PUBLICADOR'] })),
      ).toThrow(ForbiddenException);
    });
  });
});


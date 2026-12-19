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
  InMemoryReportRepository,
  NOW,
} from '../support/fixtures';

describe('EventValidatorImpl', () => {
  let reports: InMemoryReportRepository;
  let validator: EventValidatorImpl;

  beforeEach(() => {
    reports = new InMemoryReportRepository();
    validator = new EventValidatorImpl(reports);
  });

  describe('validateNewEvent', () => {
    it('RF-EVT-01 - rejects an event whose end date is not after start', () => {
      // Arrange
      const event = buildEvent({ endTime: new Date('2026-11-12T14:00:00.000Z') });
      // Act + Assert
      expect(() => validator.validateNewEvent(event, NOW)).toThrow(BusinessRuleException);
    });

    it('rejects an event that has already ended', () => {
      // Arrange
      const event = buildEvent({
        startTime: new Date('2026-11-01T10:00:00.000Z'),
        endTime: new Date('2026-11-01T12:00:00.000Z'),
      });
      // Act + Assert
      expect(() => validator.validateNewEvent(event, NOW)).toThrow('No se puede crear un evento que ya finalizó.');
    });

    it('PR-7.1 / MC-RN-043 - rejects an event whose startTime is not strictly in the future', () => {
      const event = buildEvent({
        startTime: new Date(NOW.getTime() - 60_000),
        endTime: new Date(NOW.getTime() + 60 * 60_000),
      });
      expect(() => validator.validateNewEvent(event, NOW)).toThrow(
        'La fecha de inicio del evento debe ser estrictamente futura.',
      );
    });

    it('requires facultyId for faculty-exclusive events', () => {
      // Arrange
      const event = buildEvent({ accessType: 'EXCLUSIVO_FACULTAD', facultyId: null });
      // Act + Assert
      expect(() => validator.validateNewEvent(event, NOW)).toThrow(BusinessRuleException);
    });

    it('disallows max capacity on free-access events without registration', () => {
      // Arrange
      const event = buildEvent({ requiresRegistration: false, maxCapacity: 30 });
      // Act + Assert
      expect(() => validator.validateNewEvent(event, NOW)).toThrow(BusinessRuleException);
    });

    it('accepts a valid event', () => {
      // Arrange
      const event = buildEvent();
      // Act + Assert
      expect(() => validator.validateNewEvent(event, NOW)).not.toThrow();
    });
  });

  describe('validateCanReport', () => {
    it('prevents organizer from reporting their own event', async () => {
      // Arrange
      const organizer = buildActor({ id: 'organizer-1' });
      // Act + Assert
      await expect(validator.validateCanReport(buildEvent(), organizer)).rejects.toThrow(BusinessRuleException);
    });

    it('returns 409 on a duplicate report', async () => {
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

    it('returns 400 for out-of-catalog reason or OTRO with fewer than 10 characters', async () => {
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
    it('strictly requires endsAt > startsAt > now', () => {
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
    it('allows cancelling exclusively by event owner', () => {
      // Arrange
      const event = buildEvent();
      // Act + Assert
      expect(() => validator.validateCanCancel(event, buildActor({ id: 'organizer-1' }))).not.toThrow();
    });

    it('returns 403 for non-owner third parties even with APROBADOR, ADMINISTRADOR, or PUBLICADOR', () => {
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


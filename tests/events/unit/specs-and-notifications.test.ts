import { describe, expect, it, vi } from 'vitest';
import { EventNotificationListener } from '../../../src/modules/events/listeners/event-notification.listener';
import { EventSpecs } from '../../../src/modules/events/repositories/spec/event.specs';
import type { INotificationStrategy } from '../../../src/modules/events/services/notification/notification.strategy';
import { NotificationStrategyFactory } from '../../../src/modules/events/services/notification/notification-strategy.factory';
import { NOW } from '../support/fixtures';

describe('EventSpecs (Prisma Specification)', () => {
  it('composes only the present predicates', () => {
    // Act
    const where = EventSpecs.radar({ limit: 20 }, NOW);
    // Assert
    expect(where.AND).toEqual([
      { status: 'PUBLICADO' },
      { endTime: { gte: NOW } },
      { isPublic: true },
    ]);
  });

  it('adds category, faculty, and private visibility for the user faculty', () => {
    // Act
    const where = EventSpecs.radar(
      { limit: 10, category: 'DEPORTIVO', facultyId: 'fac-1', viewerFacultyId: 'fac-1' },
      NOW,
    );
    // Assert
    expect(where.AND).toContainEqual({ category: 'DEPORTIVO' });
    expect(where.AND).toContainEqual({ facultyId: 'fac-1' });
    expect(where.AND).toContainEqual({ OR: [{ isPublic: true }, { facultyId: 'fac-1' }] });
  });
});

describe('Notifications (Observer + Factory + Strategy)', () => {
  const strategy = (channel: 'EMAIL' | 'LOG'): INotificationStrategy => ({ channel, send: vi.fn(async () => {}) });

  it('sends email when registration includes an email address', async () => {
    // Arrange
    const email = strategy('EMAIL');
    const log = strategy('LOG');
    const listener = new EventNotificationListener(new NotificationStrategyFactory([email, log]));
    // Act
    await listener.handle({
      type: 'REGISTRATION_CONFIRMED',
      eventId: 'e1',
      eventTitle: 'Hackathon',
      userId: 'u1',
      userEmail: 'u1@mail.escuelaing.edu.co',
      startTime: NOW,
      occurredAt: NOW,
    });
    // Assert
    expect(email.send).toHaveBeenCalledWith(expect.objectContaining({ recipient: 'u1@mail.escuelaing.edu.co' }));
    expect(log.send).not.toHaveBeenCalled();
  });

  it('allows skipping events delegated to transactional outbox (e.g. REGISTRATION_CONFIRMED) to avoid duplicate emails', async () => {
    const email = strategy('EMAIL');
    const log = strategy('LOG');
    const listener = new EventNotificationListener(new NotificationStrategyFactory([email, log]), {
      ignoredEventTypes: ['REGISTRATION_CONFIRMED'],
    });

    await listener.handle({
      type: 'REGISTRATION_CONFIRMED',
      eventId: 'e1',
      eventTitle: 'Hackathon',
      userId: 'u1',
      userEmail: 'u1@mail.escuelaing.edu.co',
      startTime: NOW,
      occurredAt: NOW,
    });

    expect(email.send).not.toHaveBeenCalled();
    expect(log.send).not.toHaveBeenCalled();
  });

  it('factory explicitly fails if the channel is not registered', () => {
    // Arrange
    const factory = new NotificationStrategyFactory([strategy('LOG')]);
    // Act + Assert
    expect(() => factory.getStrategy('EMAIL')).toThrow('EMAIL');
  });

  it('PR-3.5: EventNotificationListener formats dates in America/Bogota without UTC suffixes', async () => {
    const email = strategy('EMAIL');
    const log = strategy('LOG');
    const listener = new EventNotificationListener(new NotificationStrategyFactory([email, log]));
    const startUtc = new Date('2026-12-20T18:30:00.000Z');
    const endUtc = new Date('2026-12-20T20:00:00.000Z');

    await listener.handle({
      type: 'REGISTRATION_CONFIRMED',
      eventId: 'e1',
      eventTitle: 'Hackathon',
      userId: 'u1',
      userEmail: 'u1@mail.escuelaing.edu.co',
      startTime: startUtc,
      occurredAt: NOW,
    });
    await listener.handle({
      type: 'EVENT_EXTENDED',
      eventId: 'e1',
      eventTitle: 'Hackathon',
      organizerId: 'org-1',
      newEndTime: endUtc,
      occurredAt: NOW,
    });
    await listener.handle({
      type: 'EVENT_RESCHEDULED',
      eventId: 'e1',
      eventTitle: 'Hackathon',
      organizerId: 'org-1',
      startTime: startUtc,
      endTime: endUtc,
      buildingId: 'BLQ-A',
      specificLocation: 'Auditorio 1',
      occurredAt: NOW,
    });

    expect(email.send).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('20/12/2026, 1:30 p. m. (America/Bogota)'),
      }),
    );
    expect(log.send).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('20/12/2026, 3:00 p. m. (America/Bogota)'),
      }),
    );
    expect(log.send).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('Auditorio 1'),
      }),
    );
  });
});


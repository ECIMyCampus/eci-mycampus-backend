import { beforeEach, describe, expect, it } from 'vitest';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  InvalidStateException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';
import { EventsServiceImpl } from '../../../src/modules/events/services/impl/events.service.impl';
import { EventValidatorImpl } from '../../../src/modules/events/validators/impl/event.validator.impl';
import {
  buildActor,
  buildEvent,
  EVENT_ID,
  InMemoryEventRepository,
  InMemoryRegistrationRepository,
  InMemoryReportRepository,
  NOW,
  RecordingPublisher,
} from '../support/fixtures';

describe('EventsServiceImpl', () => {
  let events: InMemoryEventRepository;
  let registrations: InMemoryRegistrationRepository;
  let reports: InMemoryReportRepository;
  let publisher: RecordingPublisher;
  let service: EventsServiceImpl;

  beforeEach(() => {
    events = new InMemoryEventRepository();
    registrations = new InMemoryRegistrationRepository();
    reports = new InMemoryReportRepository();
    publisher = new RecordingPublisher();
    service = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(registrations, reports),
      publisher,
      () => NOW,
    );
  });

  it('RF-EVT-01 - crea el evento como PENDIENTE_APROBACION si el organizador no está autorizado', async () => {
    const draft = buildEvent({ id: undefined, status: 'BORRADOR' });
    const created = await service.createEvent(draft, buildActor());
    expect(created.id).toBeDefined();
    expect(created.status).toBe('PENDIENTE_APROBACION');
  });

  it('RF-EVT-02, RN-002 - publica directamente si el organizador está autorizado', async () => {
    const draft = buildEvent({ id: undefined, status: 'BORRADOR' });
    const created = await service.createEvent(draft, buildActor({ isAuthorizedOrganizer: true }));
    expect(created.status).toBe('PUBLICADO');
  });

  it('RF-EVT-03 - guarda evento como borrador sin someterlo a moderación', async () => {
    const draft = buildEvent({ id: undefined, status: 'BORRADOR' });
    const created = await service.createEvent(draft, buildActor(), true);
    expect(created.status).toBe('BORRADOR');
  });

  it('RN-018 - bloquea estudiante que ya tiene 3 propuestas pendientes (anti-spam)', async () => {
    const student = buildActor({ id: 'student-spammer', role: 'ESTUDIANTE' });
    for (let i = 1; i <= 3; i++) {
      const e = buildEvent({ id: `pending-${i}`, organizerId: student.id, status: 'PENDIENTE_APROBACION' });
      events.events.set(e.id!, e);
    }

    const newDraft = buildEvent({ id: undefined, organizerId: student.id, status: 'BORRADOR' });
    await expect(service.createEvent(newDraft, student)).rejects.toThrow(BusinessRuleException);
  });

  it('RN-021 - bloquea creación si colisiona en espacio y horario con otro evento PUBLICADO', async () => {
    const existing = buildEvent({
      id: 'existing-evt',
      buildingId: 'BLQ-A',
      specificLocation: 'Auditorio A-101',
      startTime: new Date('2026-11-20T10:00:00.000Z'),
      endTime: new Date('2026-11-20T12:00:00.000Z'),
      status: 'PUBLICADO',
    });
    events.events.set(existing.id!, existing);

    const colliding = buildEvent({
      id: undefined,
      buildingId: 'BLQ-A',
      specificLocation: 'Auditorio A-101',
      startTime: new Date('2026-11-20T11:00:00.000Z'),
      endTime: new Date('2026-11-20T13:00:00.000Z'),
      status: 'BORRADOR',
    });

    await expect(service.createEvent(colliding, buildActor({ isAuthorizedOrganizer: true }))).rejects.toThrow(
      BusinessRuleException,
    );
  });

  it('RF-MOD-01 - aprueba un evento pendiente y publica EVENT_APPROVED', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION' }));
    const approved = await service.approveEvent(EVENT_ID);
    expect(approved.status).toBe('PUBLICADO');
    expect(publisher.published).toEqual([expect.objectContaining({ type: 'EVENT_APPROVED', eventId: EVENT_ID })]);
  });

  it('responde 404 cuando el evento no existe', async () => {
    await expect(service.approveEvent('no-existe')).rejects.toThrow(ResourceNotFoundException);
  });

  it('oculta eventos no publicados a terceros (404) pero no a su organizador', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION' }));
    await expect(service.getEventById(EVENT_ID, null)).rejects.toThrow(ResourceNotFoundException);
    await expect(service.getEventById(EVENT_ID, buildActor({ id: 'organizer-1' }))).resolves.toBeDefined();
  });

  it('RF-INS-01 - inscribe al usuario y publica REGISTRATION_CONFIRMED', async () => {
    events.events.set(EVENT_ID, buildEvent());
    const attendee = buildActor();
    const registration = await service.registerAttendee(EVENT_ID, attendee);
    expect(registration.status).toBe('CONFIRMADA');
    expect(publisher.published[0]).toMatchObject({ type: 'REGISTRATION_CONFIRMED', userEmail: attendee.email });
  });

  it('RN-005 - responde 409 cuando se agotan los cupos', async () => {
    events.events.set(EVENT_ID, buildEvent());
    registrations.seatsLeft = 0;
    await expect(service.registerAttendee(EVENT_ID, buildActor())).rejects.toThrow(ConflictException);
    expect(publisher.published).toHaveLength(0);
  });

  it('responde 422 al inscribirse a un evento cancelado', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'CANCELADO' }));
    await expect(service.registerAttendee(EVENT_ID, buildActor())).rejects.toThrow(InvalidStateException);
  });

  it('cancela un evento del organizador y publica EVENT_CANCELLED', async () => {
    events.events.set(EVENT_ID, buildEvent());
    const cancelled = await service.cancelEvent(EVENT_ID, buildActor({ id: 'organizer-1' }), 'Fuerza mayor');
    expect(cancelled.status).toBe('CANCELADO');
    expect(cancelled.cancellationReason).toBe('Fuerza mayor');
    expect(publisher.published[0]?.type).toBe('EVENT_CANCELLED');
  });

  it('RF-EVT-06 - amplía horario validando conflictos', async () => {
    const event = buildEvent({
      startTime: new Date('2026-11-20T10:00:00.000Z'),
      endTime: new Date('2026-11-20T12:00:00.000Z'),
      originalEndTime: new Date('2026-11-20T12:00:00.000Z'),
    });
    events.events.set(event.id!, event);

    const extended = await service.extendEvent(
      event.id!,
      new Date('2026-11-20T13:30:00.000Z'),
      buildActor({ id: event.organizerId }),
    );
    expect(extended.endTime.toISOString()).toBe('2026-11-20T13:30:00.000Z');
  });

  it('RF-EVT-12, RNF-SEG-07 - valida magic bytes de pósters (JPEG, PNG, WebP) y rechaza binarios corruptos', () => {
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const badHeader = Buffer.from('MZ...executable binary file...');

    expect(service.validatePoster(pngHeader).detectedFormat).toBe('PNG');
    expect(service.validatePoster(jpegHeader).detectedFormat).toBe('JPEG');
    expect(() => service.validatePoster(badHeader)).toThrow(BadRequestException);
  });

  it('registra una denuncia válida', async () => {
    events.events.set(EVENT_ID, buildEvent());
    const reporter = buildActor();
    const report = await service.reportEvent(
      { eventId: EVENT_ID, reporterUserId: reporter.id, reason: 'Información falsa', description: null, status: 'RECIBIDO' },
      reporter,
    );
    expect(report.id).toBe('report-1');
  });
});

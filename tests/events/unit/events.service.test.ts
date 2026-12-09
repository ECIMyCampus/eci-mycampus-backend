import { beforeEach, describe, expect, it } from 'vitest';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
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
    const approver = buildActor({ id: 'approver-1', affiliation: 'PERSONAL', permissions: ['APROBADOR'] });
    const approved = await service.approveEvent(EVENT_ID, approver);
    expect(approved.status).toBe('PUBLICADO');
    expect(publisher.published).toEqual([expect.objectContaining({ type: 'EVENT_APPROVED', eventId: EVENT_ID })]);
  });

  it('responde 404 cuando el evento no existe', async () => {
    const approver = buildActor({ id: 'approver-1', affiliation: 'PERSONAL', permissions: ['APROBADOR'] });
    await expect(service.approveEvent('no-existe', approver)).rejects.toThrow(ResourceNotFoundException);
  });

  it('oculta eventos no publicados a terceros (404) pero no a su organizador', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION' }));
    await expect(service.getEventById(EVENT_ID, null)).rejects.toThrow(ResourceNotFoundException);
    await expect(service.getEventById(EVENT_ID, buildActor({ id: 'organizer-1' }))).resolves.toBeDefined();
  });

  it('D-01 - publica directamente con PUBLICADOR o APROBADOR, pero ADMINISTRADOR puro pasa a PENDIENTE_APROBACION', async () => {
    const publisherActor = buildActor({
      id: 'pub-1',
      affiliation: 'PERSONAL',
      permissions: ['PUBLICADOR'],
      isAuthorizedOrganizer: true,
    });
    const approverActor = buildActor({
      id: 'app-1',
      affiliation: 'PERSONAL',
      permissions: ['APROBADOR'],
    });
    const combinedActor = buildActor({
      id: 'both-1',
      affiliation: 'PERSONAL',
      permissions: ['PUBLICADOR', 'APROBADOR'],
    });
    const pureAdminActor = buildActor({
      id: 'admin-1',
      role: 'ADMIN',
      affiliation: 'PERSONAL',
      permissions: ['ADMINISTRADOR'],
      isAuthorizedOrganizer: false,
    });

    const pubCreated = await service.createEvent(buildEvent({ id: undefined, status: 'BORRADOR' }), publisherActor);
    expect(pubCreated.status).toBe('PUBLICADO');

    const appCreated = await service.createEvent(
      buildEvent({
        id: undefined,
        status: 'BORRADOR',
        specificLocation: 'Sala C-201',
      }),
      approverActor,
    );
    expect(appCreated.status).toBe('PUBLICADO');

    const bothCreated = await service.createEvent(
      buildEvent({
        id: undefined,
        status: 'BORRADOR',
        specificLocation: 'Sala C-202',
      }),
      combinedActor,
    );
    expect(bothCreated.status).toBe('PUBLICADO');

    const adminCreated = await service.createEvent(
      buildEvent({
        id: undefined,
        status: 'BORRADOR',
        specificLocation: 'Sala C-203',
      }),
      pureAdminActor,
    );
    expect(adminCreated.status).toBe('PENDIENTE_APROBACION');

    const draftByApprover = await service.createEvent(
      buildEvent({
        id: undefined,
        status: 'BORRADOR',
        specificLocation: 'Sala C-204',
      }),
      approverActor,
      true,
    );
    expect(draftByApprover.status).toBe('BORRADOR');

    // Estudiante con PUBLICADOR no queda bloqueado por límite anti-spam de 3 propuestas pendientes
    const studentPublisher = buildActor({
      id: 'student-pub',
      affiliation: 'ESTUDIANTE',
      permissions: ['PUBLICADOR'],
      isAuthorizedOrganizer: true,
    });
    for (let i = 1; i <= 3; i++) {
      events.events.set(`pend-pub-${i}`, buildEvent({ id: `pend-pub-${i}`, organizerId: 'student-pub', status: 'PENDIENTE_APROBACION' }));
    }
    const bypassSpam = await service.createEvent(
      buildEvent({
        id: undefined,
        organizerId: 'student-pub',
        specificLocation: 'Sala C-205',
        status: 'BORRADOR',
      }),
      studentPublisher,
    );
    expect(bypassSpam.status).toBe('PUBLICADO');
  });

  it('restringe lectura de BORRADOR exclusivamente al propietario (404 incluso para APROBADOR y ADMINISTRADOR)', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'BORRADOR', organizerId: 'organizer-1' }));
    const approver = buildActor({ id: 'app-1', affiliation: 'PERSONAL', permissions: ['APROBADOR'] });
    const pureAdmin = buildActor({ id: 'adm-1', affiliation: 'PERSONAL', permissions: ['ADMINISTRADOR'] });
    const publisherActor = buildActor({ id: 'pub-1', affiliation: 'PERSONAL', permissions: ['PUBLICADOR'] });

    await expect(service.getEventById(EVENT_ID, buildActor({ id: 'organizer-1' }))).resolves.toBeDefined();
    await expect(service.getEventById(EVENT_ID, approver)).rejects.toThrow(ResourceNotFoundException);
    await expect(service.getEventById(EVENT_ID, pureAdmin)).rejects.toThrow(ResourceNotFoundException);
    await expect(service.getEventById(EVENT_ID, publisherActor)).rejects.toThrow(ResourceNotFoundException);

    // En PENDIENTE_APROBACION sí pueden leer propietario, APROBADOR y ADMINISTRADOR, pero no terceros ni PUBLICADOR
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION', organizerId: 'organizer-1' }));
    await expect(service.getEventById(EVENT_ID, approver)).resolves.toBeDefined();
    await expect(service.getEventById(EVENT_ID, pureAdmin)).resolves.toBeDefined();
    await expect(service.getEventById(EVENT_ID, publisherActor)).rejects.toThrow(ResourceNotFoundException);
  });

  it('impide autoaprobación y autorrechazo (403), y restringe aprobación/rechazo a APROBADOR ajeno al evento', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION', organizerId: 'owner-approver' }));
    const ownerApprover = buildActor({ id: 'owner-approver', affiliation: 'PERSONAL', permissions: ['APROBADOR'] });
    const pureAdmin = buildActor({ id: 'admin-1', role: 'ADMIN', affiliation: 'PERSONAL', permissions: ['ADMINISTRADOR'] });
    const publisherActor = buildActor({ id: 'pub-1', affiliation: 'PERSONAL', permissions: ['PUBLICADOR'] });
    const otherApprover = buildActor({ id: 'approver-2', affiliation: 'PERSONAL', permissions: ['APROBADOR'] });

    await expect(service.approveEvent(EVENT_ID, ownerApprover)).rejects.toThrow(ForbiddenException);
    await expect(service.rejectEvent(EVENT_ID, 'Motivo de rechazo lo bastante largo.', ownerApprover)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.approveEvent(EVENT_ID, pureAdmin)).rejects.toThrow(ForbiddenException);
    await expect(service.rejectEvent(EVENT_ID, 'Motivo de rechazo lo bastante largo.', pureAdmin)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.approveEvent(EVENT_ID, publisherActor)).rejects.toThrow(ForbiddenException);

    const draftId = '22222222-2222-4222-8222-222222222222';
    events.events.set(draftId, buildEvent({ id: draftId, status: 'BORRADOR', organizerId: 'owner-approver' }));
    await expect(service.approveEvent(draftId, otherApprover)).rejects.toThrow(ResourceNotFoundException);
    await expect(service.rejectEvent(draftId, 'Motivo suficientemente largo.', otherApprover)).rejects.toThrow(
      ResourceNotFoundException,
    );
  });

  it('restringe update, extend, relocate, cancel y duplicate exclusivamente al propietario (403 para APROBADOR/ADMINISTRADOR ajenos)', async () => {
    events.events.set(
      EVENT_ID,
      buildEvent({
        organizerId: 'organizer-1',
        status: 'PUBLICADO',
        startTime: new Date('2026-11-20T10:00:00.000Z'),
        endTime: new Date('2026-11-20T12:00:00.000Z'),
        originalEndTime: new Date('2026-11-20T12:00:00.000Z'),
      }),
    );
    const nonOwners = [
      buildActor({ id: 'app-1', role: 'MODERADOR', affiliation: 'PERSONAL', permissions: ['APROBADOR'] }),
      buildActor({ id: 'adm-1', role: 'ADMIN', affiliation: 'PERSONAL', permissions: ['ADMINISTRADOR'] }),
      buildActor({
        id: 'super-1',
        role: 'ADMIN',
        affiliation: 'PERSONAL',
        permissions: ['PUBLICADOR', 'APROBADOR', 'ADMINISTRADOR'],
      }),
    ];

    for (const outsider of nonOwners) {
      await expect(service.updateEvent(EVENT_ID, { title: 'Nuevo título' }, outsider)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        service.extendEvent(EVENT_ID, new Date('2026-11-20T13:00:00.000Z'), outsider),
      ).rejects.toThrow(ForbiddenException);
      await expect(service.relocateEvent(EVENT_ID, 'BLQ-B', 'B-202', outsider)).rejects.toThrow(ForbiddenException);
      await expect(service.cancelEvent(EVENT_ID, outsider, 'Sin permiso')).rejects.toThrow(ForbiddenException);
      await expect(
        service.duplicateEvent(
          EVENT_ID,
          new Date('2026-11-25T10:00:00.000Z'),
          new Date('2026-11-25T12:00:00.000Z'),
          outsider,
        ),
      ).rejects.toThrow(ForbiddenException);
    }

    const draftId = '33333333-3333-4333-8333-333333333333';
    events.events.set(draftId, buildEvent({ id: draftId, organizerId: 'organizer-1', status: 'BORRADOR' }));
    await expect(
      service.duplicateEvent(
        draftId,
        new Date('2026-11-25T10:00:00.000Z'),
        new Date('2026-11-25T12:00:00.000Z'),
        nonOwners[0],
      ),
    ).rejects.toThrow(ResourceNotFoundException);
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

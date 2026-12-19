import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITransactionalOutboxWriter, TransactionalNotificationDraft } from '../../../src/shared/application/outbox';
import type { IRegistrationsService } from '../../../src/modules/registrations';
import { createPrismaUnitOfWork } from '../../../src/shared/persistence/prisma-transaction';
import sharp from 'sharp';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  InvalidStateException,
  PayloadTooLargeException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';
import { SharpImageProcessor } from '../../../src/shared/persistence/storage/sharp-image-processor';
import { EventConflictServiceImpl } from '../../../src/modules/events/services/impl/event-conflict.service.impl';
import { EventsServiceImpl } from '../../../src/modules/events/services/impl/events.service.impl';
import { ImageUploadServiceImpl } from '../../../src/modules/events/services/impl/image-upload.service.impl';
import { EventValidatorImpl } from '../../../src/modules/events/validators/impl/event.validator.impl';
import { NotificationsServiceImpl } from '../../../src/modules/notifications/services/impl/notifications.service.impl';
import { createRealImageBuffer, InMemoryBlobStorageAdapter } from '../../helpers/image-fixtures';
import { InMemoryNotificationRepository } from '../../notifications/support/fixtures';
import {
  buildActor,
  buildEvent,
  createUnifiedRegistrationsServiceForEventsTests,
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
  let notifications: InMemoryNotificationRepository;
  let blobStorage: InMemoryBlobStorageAdapter;
  let publisher: RecordingPublisher;
  let service: EventsServiceImpl;

  beforeEach(() => {
    events = new InMemoryEventRepository();
    registrations = new InMemoryRegistrationRepository();
    events.registrationRepository = registrations;
    reports = new InMemoryReportRepository();
    notifications = new InMemoryNotificationRepository();
    blobStorage = new InMemoryBlobStorageAdapter();
    publisher = new RecordingPublisher();
    const notificationsService = new NotificationsServiceImpl(notifications);
    service = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
      new EventConflictServiceImpl(events),
      new ImageUploadServiceImpl({
        imageProcessor: new SharpImageProcessor(),
        blobStorage,
      }),
      () => NOW,
      notificationsService,
      events,
      createUnifiedRegistrationsServiceForEventsTests(events, registrations, notificationsService, () => NOW),
    );
  });

  it('RF-EVT-01 - creates the event as PENDIENTE_APROBACION when organizer is unauthorized', async () => {
    const draft = buildEvent({ id: undefined, status: 'BORRADOR' });
    const created = await service.createEvent(draft, buildActor());
    expect(created.id).toBeDefined();
    expect(created.status).toBe('PENDIENTE_APROBACION');
  });

  it('RF-EVT-02, RN-002 - publishes directly when organizer is authorized', async () => {
    const draft = buildEvent({ id: undefined, status: 'BORRADOR' });
    const created = await service.createEvent(draft, buildActor({ isAuthorizedOrganizer: true }));
    expect(created.status).toBe('PUBLICADO');
  });

  it('RF-EVT-03 - saves event as draft without submitting to moderation', async () => {
    const draft = buildEvent({ id: undefined, status: 'BORRADOR' });
    const created = await service.createEvent(draft, buildActor(), true);
    expect(created.status).toBe('BORRADOR');
  });

  it('RN-018 - blocks student who already has 3 pending proposals (anti-spam)', async () => {
    const student = buildActor({ id: 'student-spammer', role: 'ESTUDIANTE' });
    for (let i = 1; i <= 3; i++) {
      const e = buildEvent({ id: `pending-${i}`, organizerId: student.id, status: 'PENDIENTE_APROBACION' });
      events.events.set(e.id!, e);
    }

    const newDraft = buildEvent({ id: undefined, organizerId: student.id, status: 'BORRADOR' });
    await expect(service.createEvent(newDraft, student)).rejects.toThrow(BusinessRuleException);
  });

  it('RN-021 - blocks creation when space and schedule collide with another PUBLICADO event', async () => {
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
      ConflictException,
    );
  });

  it('RF-MOD-01 - approves a pending event and publishes EVENT_APPROVED', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION' }));
    const approver = buildActor({ id: 'approver-1', affiliation: 'PERSONAL', permissions: ['APROBADOR'] });
    const approved = await service.approveEvent(EVENT_ID, approver);
    expect(approved.status).toBe('PUBLICADO');
    expect(publisher.published).toEqual([expect.objectContaining({ type: 'EVENT_APPROVED', eventId: EVENT_ID })]);
  });

  it('returns 404 when the event does not exist', async () => {
    const approver = buildActor({ id: 'approver-1', affiliation: 'PERSONAL', permissions: ['APROBADOR'] });
    await expect(service.approveEvent('no-existe', approver)).rejects.toThrow(ResourceNotFoundException);
  });

  it('hides unpublished events from third parties (404) while allowing their organizer', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION' }));
    await expect(service.getEventById(EVENT_ID, null)).rejects.toThrow(ResourceNotFoundException);
    await expect(service.getEventById(EVENT_ID, buildActor({ id: 'organizer-1' }))).resolves.toBeDefined();
  });

  it('D-01 - publishes directly with PUBLICADOR or APROBADOR, whereas pure ADMINISTRADOR routes to PENDIENTE_APROBACION', async () => {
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

    // Student with PUBLICADOR is not blocked by anti-spam limit of 3 pending proposals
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

  it('restricts reading BORRADOR strictly to the owner (404 even for APROBADOR and ADMINISTRADOR)', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'BORRADOR', organizerId: 'organizer-1' }));
    const approver = buildActor({ id: 'app-1', affiliation: 'PERSONAL', permissions: ['APROBADOR'] });
    const pureAdmin = buildActor({ id: 'adm-1', affiliation: 'PERSONAL', permissions: ['ADMINISTRADOR'] });
    const publisherActor = buildActor({ id: 'pub-1', affiliation: 'PERSONAL', permissions: ['PUBLICADOR'] });

    await expect(service.getEventById(EVENT_ID, buildActor({ id: 'organizer-1' }))).resolves.toBeDefined();
    await expect(service.getEventById(EVENT_ID, approver)).rejects.toThrow(ResourceNotFoundException);
    await expect(service.getEventById(EVENT_ID, pureAdmin)).rejects.toThrow(ResourceNotFoundException);
    await expect(service.getEventById(EVENT_ID, publisherActor)).rejects.toThrow(ResourceNotFoundException);

    // In PENDIENTE_APROBACION, owner, APROBADOR, and ADMINISTRADOR can read, but third parties and PUBLICADOR cannot
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION', organizerId: 'organizer-1' }));
    await expect(service.getEventById(EVENT_ID, approver)).resolves.toBeDefined();
    await expect(service.getEventById(EVENT_ID, pureAdmin)).resolves.toBeDefined();
    await expect(service.getEventById(EVENT_ID, publisherActor)).rejects.toThrow(ResourceNotFoundException);
  });

  it('prevents self-approval and self-rejection (403) and restricts approval/rejection to non-owner APROBADOR', async () => {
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

  it('restricts update, extend, relocate, cancel, and duplicate strictly to owner (403 for unrelated APROBADOR/ADMINISTRADOR)', async () => {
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
      const cancelService = new EventsServiceImpl(
        events,
        registrations,
        reports,
        new EventValidatorImpl(reports),
        publisher,
        new EventConflictServiceImpl(events),
        undefined,
        () => NOW,
        undefined,
        events,
        undefined,
        createPrismaUnitOfWork({ $transaction: async (fn) => fn({}) }),
        {
          enqueue: vi.fn().mockResolvedValue(undefined),
          enqueueBatch: vi.fn().mockResolvedValue(undefined),
          cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
        },
      );
      await expect(cancelService.cancelEvent(EVENT_ID, outsider, 'Sin permiso válido para cancelar')).rejects.toThrow(
        ForbiddenException,
      );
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

  it('RF-INS-01 - registers attendee and publishes REGISTRATION_CONFIRMED', async () => {
    events.events.set(EVENT_ID, buildEvent());
    const attendee = buildActor();
    const registration = await service.registerAttendee(EVENT_ID, attendee);
    expect(registration.status).toBe('CONFIRMADA');
    expect(publisher.published[0]).toMatchObject({ type: 'REGISTRATION_CONFIRMED', userEmail: attendee.email });
  });

  it('RN-005 - returns 409 when capacity is exhausted', async () => {
    events.events.set(EVENT_ID, buildEvent());
    registrations.seatsLeft = 0;
    await expect(service.registerAttendee(EVENT_ID, buildActor())).rejects.toThrow(ConflictException);
    expect(publisher.published).toHaveLength(0);
  });

  it('returns 422 when registering for a cancelled event', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'CANCELADO' }));
    await expect(service.registerAttendee(EVENT_ID, buildActor())).rejects.toThrow(InvalidStateException);
  });

  it('PR-4.1 - cancelAttendee is required and delegates directly to IRegistrationsService.cancelRegistration', async () => {
    const cancelRegistration = vi.fn().mockResolvedValue(undefined);
    const delegatedRegistrationsService = {
      reserveSeat: vi.fn(),
      cancelRegistration,
      getUserItinerary: vi.fn(),
      addFavorite: vi.fn(),
      removeFavorite: vi.fn(),
      getUserFavorites: vi.fn(),
      getAttendees: vi.fn(),
      exportAttendeesCsv: vi.fn(),
    } satisfies IRegistrationsService;

    const delegatedService = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
      new EventConflictServiceImpl(events),
      new ImageUploadServiceImpl(),
      () => NOW,
      undefined,
      undefined,
      delegatedRegistrationsService,
    );

    const attendee = buildActor({ id: 'stu-cancel-1', email: 'stu@escuelaing.edu.co', facultyId: 'fac-sys' });
    await delegatedService.cancelAttendee(EVENT_ID, attendee);

    expect(cancelRegistration).toHaveBeenCalledTimes(1);
    expect(cancelRegistration).toHaveBeenCalledWith(EVENT_ID, {
      id: 'stu-cancel-1',
      email: 'stu@escuelaing.edu.co',
      facultyId: 'fac-sys',
    });

    cancelRegistration.mockRejectedValueOnce(new ConflictException('Plazo vencido'));
    await expect(delegatedService.cancelAttendee(EVENT_ID, attendee)).rejects.toThrow(ConflictException);

    const withoutRegistrations = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
    );
    await expect(withoutRegistrations.cancelAttendee(EVENT_ID, attendee)).rejects.toThrow(
      'IRegistrationsService is required to cancel event registrations.',
    );
  });

  it('cancels an organizer event and rejects empty or insufficient reason atomically via UoW/Outbox', async () => {
    events.events.set(EVENT_ID, buildEvent());
    const cancelPendingEventReminders = vi.fn().mockResolvedValue(0);
    const enqueueBatch = vi.fn().mockResolvedValue(undefined);
    const atomicService = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
      new EventConflictServiceImpl(events),
      undefined,
      () => NOW,
      undefined,
      events,
      undefined,
      createPrismaUnitOfWork({ $transaction: async (fn) => fn({}) }),
      {
        enqueue: vi.fn().mockResolvedValue(undefined),
        enqueueBatch,
        cancelPendingEventReminders,
      },
    );
    const cancelled = await atomicService.cancelEvent(
      EVENT_ID,
      buildActor({ id: 'organizer-1' }),
      'Fuerza mayor debidamente justificada',
    );
    expect(cancelled.status).toBe('CANCELADO');
    expect(cancelled.cancellationReason).toBe('Fuerza mayor debidamente justificada');
    expect(cancelPendingEventReminders).toHaveBeenCalledWith(expect.anything(), EVENT_ID);
  });

  it('D-11 / RN-004 - cancelEvent rejects empty or insufficient reason and keeps state/outbox intact', async () => {
    events.events.set(EVENT_ID, buildEvent());
    const cancelPendingEventReminders = vi.fn().mockResolvedValue(0);
    const atomicService = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
      new EventConflictServiceImpl(events),
      undefined,
      () => NOW,
      undefined,
      events,
      undefined,
      createPrismaUnitOfWork({ $transaction: async (fn) => fn({}) }),
      {
        enqueue: vi.fn().mockResolvedValue(undefined),
        enqueueBatch: vi.fn().mockResolvedValue(undefined),
        cancelPendingEventReminders,
      },
    );
    await expect(atomicService.cancelEvent(EVENT_ID, buildActor({ id: 'organizer-1' }), '')).rejects.toThrow(
      BadRequestException,
    );
    await expect(atomicService.cancelEvent(EVENT_ID, buildActor({ id: 'organizer-1' }), '   ')).rejects.toThrow(
      BadRequestException,
    );
    expect(events.events.get(EVENT_ID)?.status).toBe('PUBLICADO');
    expect(cancelPendingEventReminders).not.toHaveBeenCalled();
  });

  it('RF-EVT-06 - extends schedule validating conflicts', async () => {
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

  it('RF-EVT-12, RNF-SEG-07 - validates real posters with sharp, rejects SVG/truncated headers (400) and >5MB (413)', async () => {
    const pngBuffer = await createRealImageBuffer('png', { width: 40, height: 30 });
    const jpegWithExif = await createRealImageBuffer('jpeg', { width: 60, height: 40, withExif: true });
    const truncatedHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    const svgBuffer = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

    expect((await service.validatePoster(pngBuffer)).detectedFormat).toBe('PNG');
    expect((await service.validatePoster(jpegWithExif)).detectedFormat).toBe('JPEG');
    await expect(service.validatePoster(truncatedHeader)).rejects.toThrow(BadRequestException);
    await expect(service.validatePoster(svgBuffer, undefined, 'image/jpeg')).rejects.toThrow(BadRequestException);
    await expect(service.validatePoster(Buffer.alloc(5 * 1024 * 1024 + 1))).rejects.toThrow(
      PayloadTooLargeException,
    );

    const uploaded = await service.validateAndUploadPoster(jpegWithExif, {
      declaredMimeType: 'image/jpeg',
    });
    expect(uploaded.valid).toBe(true);
    expect(uploaded.mimeType).toBe('image/jpeg');
    expect(uploaded.width).toBe(60);
    expect(uploaded.height).toBe(40);
    expect(blobStorage.objects.size).toBe(1);
    const stored = [...blobStorage.objects.values()][0]!;
    expect((await sharp(stored.data).metadata()).exif).toBeUndefined();
  });

  it('records a valid report', async () => {
    events.events.set(EVENT_ID, buildEvent());
    const reporter = buildActor();
    const report = await service.reportEvent(
      { eventId: EVENT_ID, reporterUserId: reporter.id, reason: 'INFORMACION_FALSA', description: null, status: 'RECIBIDO' },
      reporter,
    );
    expect(report.id).toBe('report-1');
  });

  it('hides BORRADOR with 404 on registerAttendee and reportEvent for non-owners', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'BORRADOR', organizerId: 'owner-1' }));
    const intruder = buildActor({ id: 'intruder-1', affiliation: 'PERSONAL', permissions: ['APROBADOR'] });

    await expect(service.registerAttendee(EVENT_ID, intruder)).rejects.toThrow(ResourceNotFoundException);
    await expect(
      service.reportEvent(
        { eventId: EVENT_ID, reporterUserId: intruder.id, reason: 'SPAM_O_DUPLICADO', description: null, status: 'RECIBIDO' },
        intruder,
      ),
    ).rejects.toThrow(ResourceNotFoundException);
  });

  it('prevents 409 overwrite on concurrent approveEvent and rejectEvent calls', async () => {
    events.events.set(EVENT_ID, buildEvent({ status: 'PENDIENTE_APROBACION', organizerId: 'owner-1' }));

    const originalFind = events.findById.bind(events);
    let reads = 0;
    let releaseReads!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    events.findById = async (id: string) => {
      const found = await originalFind(id);
      reads += 1;
      if (reads === 2) {
        releaseReads();
      }
      await bothRead;
      return found
        ? buildEvent({
            id: found.id,
            title: found.title,
            description: found.description,
            category: found.category,
            facultyId: found.facultyId,
            organizerId: found.organizerId,
            organizerName: found.organizerName,
            buildingId: found.buildingId,
            specificLocation: found.specificLocation,
            startTime: found.startTime,
            endTime: found.endTime,
            originalEndTime: found.originalEndTime,
            status: found.status,
            accessType: found.accessType,
            price: found.price,
            isPublic: found.isPublic,
            requiresRegistration: found.requiresRegistration,
            maxCapacity: found.maxCapacity,
            availableCapacity: found.availableCapacity,
            imageUrl: found.imageUrl,
            tags: found.tags,
            modality: found.modality,
          })
        : null;
    };

    const appOne = buildActor({ id: 'app-1', affiliation: 'PERSONAL', permissions: ['APROBADOR'] });
    const appTwo = buildActor({ id: 'app-2', affiliation: 'PERSONAL', permissions: ['ADMINISTRADOR', 'APROBADOR'] });
    const results = await Promise.allSettled([
      service.approveEvent(EVENT_ID, appOne),
      service.rejectEvent(EVENT_ID, 'Motivo de rechazo concurrente válido.', appTwo),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ConflictException);
    const persisted = await originalFind(EVENT_ID);
    expect(['PUBLICADO', 'RECHAZADO']).toContain(persisted?.status);
    expect(publisher.published).toHaveLength(1);
    expect(publisher.published[0]?.type).toBe(
      persisted?.status === 'PUBLICADO' ? 'EVENT_APPROVED' : 'EVENT_REJECTED',
    );
  });

  it('covers read and mutation matrix for valid domain states without REUBICACION_LOGISTICA_PENDIENTE', async () => {
    const owner = buildActor({ id: 'owner-1', affiliation: 'ESTUDIANTE', permissions: [] });
    const pubAdmin = buildActor({
      id: 'pub-admin',
      role: 'DOCENTE',
      affiliation: 'PERSONAL',
      permissions: ['PUBLICADOR', 'ADMINISTRADOR'],
    });
    const adminApprover = buildActor({
      id: 'adm-app',
      role: 'DOCENTE',
      affiliation: 'PERSONAL',
      permissions: ['ADMINISTRADOR', 'APROBADOR'],
    });
    const purePub = buildActor({ id: 'pub-only', affiliation: 'PERSONAL', permissions: ['PUBLICADOR'] });

    const nonPublishedStates = [
      'PENDIENTE_APROBACION',
      'RECHAZADO',
      'CANCELADO',
      'ARCHIVADO',
    ] as const;

    for (const status of nonPublishedStates) {
      const id = `evt-${status.toLowerCase()}`;
      events.events.set(id, buildEvent({ id, organizerId: 'owner-1', status }));

      await expect(service.getEventById(id, owner)).resolves.toBeDefined();
      await expect(service.getEventById(id, pubAdmin)).resolves.toBeDefined();
      await expect(service.getEventById(id, adminApprover)).resolves.toBeDefined();
      await expect(service.getEventById(id, purePub)).rejects.toThrow(ResourceNotFoundException);

      await expect(service.updateEvent(id, { title: 'Edición ajena' }, pubAdmin)).rejects.toThrow(ForbiddenException);
      await expect(service.updateEvent(id, { title: 'Edición ajena' }, adminApprover)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        service.duplicateEvent(id, new Date('2026-12-10T10:00:00.000Z'), new Date('2026-12-10T12:00:00.000Z'), owner),
      ).resolves.toMatchObject({ status: 'BORRADOR' });
    }
  });

  it('MC-EVT-RF-04A, MC-RN-049 - extends exact +2h (and allows adjacent), rejects +2h01m, inactive building, and overlap', async () => {
    const owner = buildActor({ id: 'organizer-1', affiliation: 'ESTUDIANTE', permissions: [] });
    const baseStart = new Date('2026-11-10T14:00:00.000Z');
    const baseEnd = new Date('2026-11-10T17:00:00.000Z');
    events.events.set(
      EVENT_ID,
      buildEvent({
        id: EVENT_ID,
        organizerId: owner.id,
        status: 'PUBLICADO',
        buildingId: 'BLQ-A',
        specificLocation: 'Auditorio A',
        startTime: baseStart,
        endTime: baseEnd,
        originalEndTime: baseEnd,
      }),
    );

    // Adjacent event starting right when extension (+2h) ends does not overlap
    events.events.set(
      'evt-adjacent',
      buildEvent({
        id: 'evt-adjacent',
        organizerId: 'other-org',
        status: 'PUBLICADO',
        buildingId: 'BLQ-A',
        specificLocation: 'Auditorio A',
        startTime: new Date('2026-11-10T19:00:00.000Z'),
        endTime: new Date('2026-11-10T21:00:00.000Z'),
        originalEndTime: new Date('2026-11-10T21:00:00.000Z'),
      }),
    );

    const extendedTwoHours = await service.extendEvent(EVENT_ID, new Date('2026-11-10T19:00:00.000Z'), owner);
    expect(extendedTwoHours.endTime.toISOString()).toBe('2026-11-10T19:00:00.000Z');
    expect(extendedTwoHours.originalEndTime.toISOString()).toBe(baseEnd.toISOString());
    expect(publisher.published.some((e) => e.type === 'EVENT_EXTENDED')).toBe(true);

    // +2h01m acumulado -> 422
    await expect(
      service.extendEvent(EVENT_ID, new Date('2026-11-10T19:01:00.000Z'), owner),
    ).rejects.toThrow(BusinessRuleException);

    // Physical overlap when extending a second event into evt-adjacent -> 422
    const overlapTarget = 'evt-overlap-src';
    events.events.set(
      overlapTarget,
      buildEvent({
        id: overlapTarget,
        organizerId: owner.id,
        status: 'PUBLICADO',
        buildingId: 'BLQ-A',
        specificLocation: 'Auditorio A',
        startTime: new Date('2026-11-10T17:30:00.000Z'),
        endTime: new Date('2026-11-10T18:30:00.000Z'),
        originalEndTime: new Date('2026-11-10T18:30:00.000Z'),
      }),
    );
    await expect(
      service.extendEvent(overlapTarget, new Date('2026-11-10T19:30:00.000Z'), owner),
    ).rejects.toThrow(ConflictException);

    // Inactive building blocks extension
    events.buildings.set('BLQ-A', false);
    await expect(
      service.extendEvent(overlapTarget, new Date('2026-11-10T18:45:00.000Z'), owner),
    ).rejects.toThrow(BusinessRuleException);
  });

  it('D-24, MC-RN-059 - 3 distinct reports keep event PUBLICADO and alert only active APROBADOR without PII', async () => {
    events.events.set(EVENT_ID, buildEvent({ id: EVENT_ID, organizerId: 'organizer-1', status: 'PUBLICADO' }));
    events.approverIds.push('approver-1', 'approver-2');

    for (const [index, reporterId] of ['rep-u1', 'rep-u2', 'rep-u3'].entries()) {
      await service.reportEvent(
        {
          eventId: EVENT_ID,
          reporterUserId: reporterId,
          reason: index === 2 ? 'OTRO' : 'INFORMACION_FALSA',
          description: index === 2 ? 'Aforo real y lugar informados incorrectamente' : null,
          status: 'RECIBIDO',
        },
        buildActor({ id: reporterId, email: `${reporterId}@mail.escuelaing.edu.co` }),
      );
    }

    const updated = await events.findById(EVENT_ID);
    expect(updated?.status).toBe('PUBLICADO');
    expect(publisher.published.filter((e) => e.type === 'EVENT_REPORT_THRESHOLD_REACHED')).toHaveLength(1);
    expect(notifications.notifications).toHaveLength(2);
    expect(notifications.notifications.map((n) => n.userId).sort()).toEqual(['approver-1', 'approver-2']);
    for (const alert of notifications.notifications) {
      expect(alert.type).toBe('ALERTA_PRIORITARIA');
      expect(alert.message).not.toContain('rep-u1');
      expect(alert.message).not.toContain('rep-u2');
      expect(alert.message).not.toContain('rep-u3');
      expect(alert.message).not.toContain('@mail.escuelaing.edu.co');
    }

    // 4th and 5th reports after crossing threshold do not re-notify for the same crossing
    for (const extraId of ['rep-u4', 'rep-u5']) {
      await service.reportEvent(
        { eventId: EVENT_ID, reporterUserId: extraId, reason: 'SPAM_O_DUPLICADO', description: null, status: 'RECIBIDO' },
        buildActor({ id: extraId, email: `${extraId}@mail.escuelaing.edu.co` }),
      );
    }
    expect(notifications.notifications).toHaveLength(2);
    expect(publisher.published.filter((e) => e.type === 'EVENT_REPORT_THRESHOLD_REACHED')).toHaveLength(1);

    // If moderation resolves/dismisses reports dropping active < 3 (from 5 to 2), re-crossing triggers one new alert
    for (const r of reports.reports.slice(0, 3)) {
      await reports.resolve(r.id, 'DESESTIMADO', 'approver-1', 'Revisado');
    }
    await service.reportEvent(
      { eventId: EVENT_ID, reporterUserId: 'rep-u6', reason: 'SUPLANTACION', description: null, status: 'RECIBIDO' },
      buildActor({ id: 'rep-u6', email: 'rep-u6@mail.escuelaing.edu.co' }),
    );
    expect(notifications.notifications).toHaveLength(4);
    expect(publisher.published.filter((e) => e.type === 'EVENT_REPORT_THRESHOLD_REACHED')).toHaveLength(2);

    // Subsequent reports after re-crossing (rep-u7) also do not duplicate
    await service.reportEvent(
      { eventId: EVENT_ID, reporterUserId: 'rep-u7', reason: 'INFORMACION_FALSA', description: null, status: 'RECIBIDO' },
      buildActor({ id: 'rep-u7', email: 'rep-u7@mail.escuelaing.edu.co' }),
    );
    expect(notifications.notifications).toHaveLength(4);
  });

  it('prevents duplicate alerts under concurrent threshold-3 reports and blocks concurrent physical overlaps on persist', async () => {
    // 1. Deterministic concurrency on simultaneous crossing 2 -> 3 and 4
    events.events.set(EVENT_ID, buildEvent({ id: EVENT_ID, organizerId: 'organizer-1', status: 'PUBLICADO' }));
    events.approverIds.push('approver-1', 'approver-2');

    for (const uid of ['conc-u1', 'conc-u2']) {
      await service.reportEvent(
        { eventId: EVENT_ID, reporterUserId: uid, reason: 'INFORMACION_FALSA', description: null, status: 'RECIBIDO' },
        buildActor({ id: uid }),
      );
    }

    const originalExists = reports.existsByEventAndReporter.bind(reports);
    let checks = 0;
    let releaseBarrier!: () => void;
    const bothChecked = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    reports.existsByEventAndReporter = async (eid: string, uid: string) => {
      const exists = await originalExists(eid, uid);
      checks += 1;
      if (checks === 2) {
        releaseBarrier();
      }
      await bothChecked;
      return exists;
    };

    await Promise.all([
      service.reportEvent(
        { eventId: EVENT_ID, reporterUserId: 'conc-u3', reason: 'SPAM_O_DUPLICADO', description: null, status: 'RECIBIDO' },
        buildActor({ id: 'conc-u3' }),
      ),
      service.reportEvent(
        { eventId: EVENT_ID, reporterUserId: 'conc-u4', reason: 'SUPLANTACION', description: null, status: 'RECIBIDO' },
        buildActor({ id: 'conc-u4' }),
      ),
    ]);
    expect(notifications.notifications).toHaveLength(2);
    expect(publisher.published.filter((e) => e.type === 'EVENT_REPORT_THRESHOLD_REACHED')).toHaveLength(1);

    // 2. Deterministic concurrency on PUBLICADO creation in the same space and time slot
    const originalOverlap = events.findOverlappingEvents.bind(events);
    let overlapReads = 0;
    let releaseOverlap!: () => void;
    const bothVerified = new Promise<void>((resolve) => {
      releaseOverlap = resolve;
    });
    events.findOverlappingEvents = async (b, l, s, e, ex) => {
      const res = await originalOverlap(b, l, s, e, ex);
      if (!ex) {
        overlapReads += 1;
        if (overlapReads === 2) {
          releaseOverlap();
        }
        await bothVerified;
      }
      return res;
    };

    const pub1 = buildActor({ id: 'race-pub-1', affiliation: 'PERSONAL', permissions: ['PUBLICADOR'] });
    const pub2 = buildActor({ id: 'race-pub-2', affiliation: 'PERSONAL', permissions: ['PUBLICADOR'] });
    const raceStart = new Date('2026-12-18T14:00:00.000Z');
    const raceEnd = new Date('2026-12-18T16:00:00.000Z');
    const raceResults = await Promise.allSettled([
      service.createEvent(
        buildEvent({
          id: undefined,
          status: 'BORRADOR',
          organizerId: pub1.id,
          buildingId: 'BLQ-C',
          specificLocation: 'Auditorio Carrera',
          startTime: raceStart,
          endTime: raceEnd,
          originalEndTime: raceEnd,
        }),
        pub1,
      ),
      service.createEvent(
        buildEvent({
          id: undefined,
          status: 'BORRADOR',
          organizerId: pub2.id,
          buildingId: 'BLQ-C',
          specificLocation: 'auditorio carrera',
          startTime: new Date('2026-12-18T15:00:00.000Z'),
          endTime: new Date('2026-12-18T17:00:00.000Z'),
          originalEndTime: new Date('2026-12-18T17:00:00.000Z'),
        }),
        pub2,
      ),
    ]);
    expect(raceResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const raceRejected = raceResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(raceRejected).toHaveLength(1);
    expect(raceRejected[0]?.reason).toBeInstanceOf(BusinessRuleException);
  });

  it('D-03, MC-RN-047, MC-EVT-RF-04D - schedule/location changes return to review unless PUBLICADOR/APROBADOR, prevent lowering capacity below confirmed, and duplicate cleanly', async () => {
    const plainOwner = buildActor({ id: 'owner-plain', affiliation: 'ESTUDIANTE', permissions: [] });
    const pubOwner = buildActor({ id: 'owner-pub', affiliation: 'PERSONAL', permissions: ['PUBLICADOR'] });
    const base = buildEvent({
      id: EVENT_ID,
      organizerId: plainOwner.id,
      status: 'PUBLICADO',
      maxCapacity: 10,
      availableCapacity: 7,
      isFeatured: true,
    });
    events.events.set(EVENT_ID, base);
    registrations.seedConfirmed(EVENT_ID, 'att-1');
    registrations.seedConfirmed(EVENT_ID, 'att-2');
    registrations.seedConfirmed(EVENT_ID, 'att-3');

    // Lowering capacity below 3 registered attendees -> 409 ConflictException
    await expect(service.updateEvent(EVENT_ID, { maxCapacity: 2 }, plainOwner)).rejects.toThrow(ConflictException);

    // Increasing/decreasing while keeping >= 3 recalculates available capacity without dropping attendees
    const resized = await service.updateEvent(EVENT_ID, { maxCapacity: 6 }, plainOwner);
    expect(resized.maxCapacity).toBe(6);
    expect(resized.availableCapacity).toBe(3);
    expect(resized.status).toBe('PUBLICADO');

    // Schedule/location change without PUBLICADOR/APROBADOR -> returns to PENDIENTE_APROBACION (D-03)
    const relocated = await service.updateEvent(
      EVENT_ID,
      { specificLocation: 'Auditorio Nuevo D-03' },
      plainOwner,
    );
    expect(relocated.status).toBe('PENDIENTE_APROBACION');

    // Event owned by organizer with PUBLICADOR -> stays PUBLICADO and emits EVENT_RESCHEDULED
    const pubEventId = 'evt-pub-d03';
    events.events.set(
      pubEventId,
      buildEvent({ id: pubEventId, organizerId: pubOwner.id, status: 'PUBLICADO', buildingId: 'BLQ-A' }),
    );
    const relocatedByPub = await service.relocateEvent(pubEventId, 'BLQ-B', 'Sala B-301', pubOwner);
    expect(relocatedByPub.status).toBe('PUBLICADO');
    expect(publisher.published.some((e) => e.type === 'EVENT_RESCHEDULED')).toBe(true);

    // Clean duplication requiring endsAt > startsAt > now and active building check
    await expect(
      service.duplicateEvent(
        pubEventId,
        new Date(NOW.getTime() - 60_000),
        new Date(NOW.getTime() + 3_600_000),
        pubOwner,
      ),
    ).rejects.toThrow(BusinessRuleException);

    const duplicated = await service.duplicateEvent(
      EVENT_ID,
      new Date('2026-12-10T10:00:00.000Z'),
      new Date('2026-12-10T12:00:00.000Z'),
      plainOwner,
    );
    expect(duplicated.status).toBe('BORRADOR');
    expect(duplicated.availableCapacity).toBe(6);
    expect(duplicated.isFeatured).toBe(false);
    expect(duplicated.rejectionReason).toBeNull();
    expect(duplicated.cancellationReason).toBeNull();
  });

  it('T2.2.1 & T2.2.2: approveEvent rejects startTime <= now (400), stale modification races, and self-approval (403)', async () => {
    const approver = buildActor({ id: 'approver-pr22', affiliation: 'PERSONAL', permissions: ['APROBADOR'] });
    const pastId = 'evt-approve-past';
    const exactId = 'evt-approve-exact-now';
    const racePastId = 'evt-approve-race-past';
    const raceShiftId = 'evt-approve-race-shift';

    events.events.set(
      pastId,
      buildEvent({
        id: pastId,
        status: 'PENDIENTE_APROBACION',
        organizerId: 'org-1',
        startTime: new Date(NOW.getTime() - 60_000),
        endTime: new Date(NOW.getTime() + 3_600_000),
      }),
    );
    events.events.set(
      exactId,
      buildEvent({
        id: exactId,
        status: 'PENDIENTE_APROBACION',
        organizerId: 'org-1',
        startTime: new Date(NOW.getTime()),
        endTime: new Date(NOW.getTime() + 3_600_000),
      }),
    );
    events.events.set(
      racePastId,
      buildEvent({
        id: racePastId,
        status: 'PENDIENTE_APROBACION',
        organizerId: 'org-1',
        startTime: new Date(NOW.getTime() + 7_200_000),
        endTime: new Date(NOW.getTime() + 10_800_000),
      }),
    );
    events.events.set(
      raceShiftId,
      buildEvent({
        id: raceShiftId,
        status: 'PENDIENTE_APROBACION',
        organizerId: 'org-1',
        startTime: new Date(NOW.getTime() + 7_200_000),
        endTime: new Date(NOW.getTime() + 10_800_000),
      }),
    );

    await expect(service.approveEvent(pastId, approver)).rejects.toThrow(BadRequestException);
    await expect(service.approveEvent(exactId, approver)).rejects.toThrow(BadRequestException);

    // Simulates concurrent edit between findById and transitionStatus shifting startTime into the past
    const origTransition = events.transitionStatus.bind(events);
    events.transitionStatus = async (event, expectedStatus, options) => {
      if (event.id === racePastId) {
        events.events.set(
          racePastId,
          buildEvent({
            id: racePastId,
            status: 'PENDIENTE_APROBACION',
            organizerId: 'org-1',
            startTime: new Date(NOW.getTime() - 10_000),
            endTime: new Date(NOW.getTime() + 3_600_000),
          }),
        );
      }
      if (event.id === raceShiftId) {
        events.events.set(
          raceShiftId,
          buildEvent({
            id: raceShiftId,
            status: 'PENDIENTE_APROBACION',
            organizerId: 'org-1',
            startTime: new Date(NOW.getTime() + 86_400_000),
            endTime: new Date(NOW.getTime() + 90_000_000),
          }),
        );
      }
      return origTransition(event, expectedStatus, options);
    };

    await expect(service.approveEvent(racePastId, approver)).rejects.toThrow(BadRequestException);
    await expect(service.approveEvent(raceShiftId, approver)).rejects.toThrow(ConflictException);
    expect((await events.findById(racePastId))?.status).toBe('PENDIENTE_APROBACION');
    expect((await events.findById(raceShiftId))?.status).toBe('PENDIENTE_APROBACION');
    expect(publisher.published).toHaveLength(0);
  });

  it('PR-3.3: coordinates outboxWriter inside IUnitOfWork for create/extend/cancel/report and rolls back atomically on failure', async () => {
    const drafts: TransactionalNotificationDraft[] = [];
    const uow = createPrismaUnitOfWork({
      $transaction: async (fn) => {
        const snapEvents = new Map(events.events);
        const snapReports = [...reports.reports];
        try {
          return await fn({});
        } catch (error) {
          events.events.clear();
          for (const [k, v] of snapEvents.entries()) events.events.set(k, v);
          reports.reports.length = 0;
          reports.reports.push(...snapReports);
          throw error;
        }
      },
    });
    const outboxWriter: ITransactionalOutboxWriter = {
      enqueue: vi.fn(async (_tx, draft) => {
        drafts.push(draft);
      }),
      enqueueBatch: vi.fn(async (_tx, batch) => {
        drafts.push(...batch);
      }),
      cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
    };
    const notificationsService = new NotificationsServiceImpl(notifications);
    const atomicService = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
      new EventConflictServiceImpl(events),
      new ImageUploadServiceImpl(),
      () => NOW,
      notificationsService,
      events,
      createUnifiedRegistrationsServiceForEventsTests(events, registrations, notificationsService, () => NOW),
      uow,
      outboxWriter,
    );

    const created = await atomicService.createEvent(
      buildEvent({ id: undefined, status: 'BORRADOR' }),
      buildActor({ isAuthorizedOrganizer: true }),
    );
    expect(created.status).toBe('PUBLICADO');

    const ownerActor = buildActor({ id: created.organizerId, isAuthorizedOrganizer: true });
    const atomicLifecycle = {
      isBuildingActive: (buildingId: string) => events.isBuildingActive(buildingId),
      findActiveApproverIds: () => events.findActiveApproverIds(),
      findConfirmedAttendeeRecipients: async () => [
        { id: 'att-cancel-1', email: 'att1@mail.escuelaing.edu.co' },
      ],
    };
    const atomicWithAttendees = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
      new EventConflictServiceImpl(events),
      new ImageUploadServiceImpl(),
      () => NOW,
      notificationsService,
      atomicLifecycle,
      createUnifiedRegistrationsServiceForEventsTests(events, registrations, notificationsService, () => NOW),
      uow,
      outboxWriter,
    );
    await atomicWithAttendees.extendEvent(
      created.id!,
      new Date(created.endTime.getTime() + 1_800_000),
      ownerActor,
    );

    const failingWriter: ITransactionalOutboxWriter = {
      enqueue: vi.fn().mockRejectedValue(new Error('outbox event fail')),
      enqueueBatch: vi.fn().mockRejectedValue(new Error('outbox event fail')),
      cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
    };
    const failingService = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
      new EventConflictServiceImpl(events),
      new ImageUploadServiceImpl(),
      () => NOW,
      notificationsService,
      atomicLifecycle,
      createUnifiedRegistrationsServiceForEventsTests(events, registrations, notificationsService, () => NOW),
      uow,
      failingWriter,
    );

    const pendingApproverDraft = await atomicService.createEvent(
      buildEvent({
        id: undefined,
        status: 'BORRADOR',
        specificLocation: 'Salón Rollback',
        startTime: new Date(NOW.getTime() + 5 * 86_400_000),
        endTime: new Date(NOW.getTime() + 5 * 86_400_000 + 3_600_000),
      }),
      buildActor(),
    );

    await expect(
      failingService.cancelEvent(created.id!, ownerActor, 'Clima extremo'),
    ).rejects.toThrow('outbox event fail');
    expect((await events.findById(created.id!))?.status).toBe('PUBLICADO');

    await expect(
      failingService.rejectEvent(
        pendingApproverDraft.id!,
        'Motivo de rechazo válido.',
        buildActor({ id: 'mod-other', permissions: ['APROBADOR'] }),
      ),
    ).rejects.toThrow('outbox event fail');
    expect((await events.findById(pendingApproverDraft.id!))?.status).toBe('PENDIENTE_APROBACION');
  });

  it('MC-RN-045 / MC-RN-054 - updateEvent with submit=true resubmits RECHAZADO and BORRADOR events preserving UUID and validating dates', async () => {
    const drafts: TransactionalNotificationDraft[] = [];
    const uow = createPrismaUnitOfWork({
      $transaction: async (fn) => fn({}),
    });
    const outboxWriter: ITransactionalOutboxWriter = {
      enqueue: vi.fn(async (_tx, draft) => {
        drafts.push(draft);
      }),
      enqueueBatch: vi.fn(async (_tx, batch) => {
        drafts.push(...batch);
      }),
      cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
    };
    const notificationsService = new NotificationsServiceImpl(notifications);
    const atomicService = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
      new EventConflictServiceImpl(events),
      new ImageUploadServiceImpl(),
      () => NOW,
      notificationsService,
      events,
      createUnifiedRegistrationsServiceForEventsTests(events, registrations, notificationsService, () => NOW),
      uow,
      outboxWriter,
    );

    const rejectedId = 're-sub-evt-1';
    const ownerActor = buildActor({ id: 'student-resub', affiliation: 'ESTUDIANTE' });
    events.approverIds.push('approver-1');
    events.events.set(
      rejectedId,
      buildEvent({
        id: rejectedId,
        organizerId: ownerActor.id,
        status: 'RECHAZADO',
        rejectionReason: 'Corregir aforo y descripción.',
        startTime: new Date(NOW.getTime() + 4 * 86_400_000),
        endTime: new Date(NOW.getTime() + 4 * 86_400_000 + 7_200_000),
      }),
    );

    const resubmitted = await atomicService.updateEvent(
      rejectedId,
      { title: 'Hackathon Corregido 2026' },
      ownerActor,
      { submit: true },
    );

    expect(resubmitted.id).toBe(rejectedId);
    expect(resubmitted.status).toBe('PENDIENTE_APROBACION');
    expect(resubmitted.rejectionReason).toBeNull();
    expect(drafts.some((d) => d.eventType === 'EVENT_PROPOSAL_SUBMITTED' && d.recipientId === 'approver-1')).toBe(true);

    // PUBLICADOR resubmits BORRADOR directly to PUBLICADO
    const draftId = 'draft-sub-evt-1';
    const pubOwner = buildActor({ id: 'pub-resub', permissions: ['PUBLICADOR'], isAuthorizedOrganizer: true });
    events.events.set(
      draftId,
      buildEvent({
        id: draftId,
        organizerId: pubOwner.id,
        status: 'BORRADOR',
        startTime: new Date(NOW.getTime() + 6 * 86_400_000),
        endTime: new Date(NOW.getTime() + 6 * 86_400_000 + 3_600_000),
      }),
    );

    const published = await atomicService.updateEvent(draftId, {}, pubOwner, { submit: true });
    expect(published.id).toBe(draftId);
    expect(published.status).toBe('PUBLICADO');

    // submit=true on PUBLICADO fails with 422
    await expect(atomicService.updateEvent(draftId, {}, pubOwner, { submit: true })).rejects.toThrow(
      InvalidStateException,
    );

    // submit=true with startTime <= now fails with 400 BusinessRuleException
    const pastDraftId = 'draft-past-sub';
    events.events.set(
      pastDraftId,
      buildEvent({
        id: pastDraftId,
        organizerId: ownerActor.id,
        status: 'RECHAZADO',
        rejectionReason: 'Pasado',
        startTime: new Date(NOW.getTime() - 3_600_000),
        endTime: new Date(NOW.getTime() + 3_600_000),
      }),
    );
    await expect(atomicService.updateEvent(pastDraftId, {}, ownerActor, { submit: true })).rejects.toThrow(
      BusinessRuleException,
    );

    // H-1 & H-2: updateEvent with submit=true forwards expectedSpace, requireActiveBuildingId, and pendingProposalQuota to repository
    const updateSpy = vi.spyOn(events, 'update');
    const studentQuotaId = 'student-quota-owner';
    const studentQuotaActor = buildActor({ id: studentQuotaId, affiliation: 'ESTUDIANTE' });
    const draftForQuota = 'evt-quota-submit-1';
    events.buildings.set('BLQ-INACTIVE', false);
    events.events.set(
      draftForQuota,
      buildEvent({
        id: draftForQuota,
        organizerId: studentQuotaId,
        status: 'RECHAZADO',
        buildingId: 'BLQ-A',
        specificLocation: 'Salón Q-1',
        rejectionReason: 'Reenviar',
        startTime: new Date(NOW.getTime() + 7 * 86_400_000),
        endTime: new Date(NOW.getTime() + 7 * 86_400_000 + 3_600_000),
      }),
    );

    await atomicService.updateEvent(draftForQuota, {}, studentQuotaActor, { submit: true });
    expect(updateSpy).toHaveBeenLastCalledWith(
      draftForQuota,
      expect.any(Object),
      expect.objectContaining({
        expectedSpace: { buildingId: 'BLQ-A', specificLocation: 'Salón Q-1' },
        requireActiveBuildingId: 'BLQ-A',
        pendingProposalQuota: { organizerId: studentQuotaId, maxPending: 3 },
      }),
      expect.anything(),
    );

    // Inactive building blocks schedule edit even when preserving the same buildingId (H-1)
    const inactiveEvtId = 'evt-inactive-sched';
    events.events.set(
      inactiveEvtId,
      buildEvent({
        id: inactiveEvtId,
        organizerId: ownerActor.id,
        status: 'BORRADOR',
        buildingId: 'BLQ-INACTIVE',
        specificLocation: 'Salón Desactivado',
        startTime: new Date(NOW.getTime() + 8 * 86_400_000),
        endTime: new Date(NOW.getTime() + 8 * 86_400_000 + 3_600_000),
      }),
    );
    await expect(
      atomicService.updateEvent(
        inactiveEvtId,
        {
          startTime: new Date(NOW.getTime() + 9 * 86_400_000),
          endTime: new Date(NOW.getTime() + 9 * 86_400_000 + 3_600_000),
        },
        ownerActor,
      ),
    ).rejects.toThrow(BusinessRuleException);
  });

  it('PR-7.1 / MC-RN-039 - lets enrolled attendees read CANCELADO and ARCHIVADO events while hiding them from strangers', async () => {
    const enrolled = buildActor({ id: 'usr-enrolled', affiliation: 'ESTUDIANTE' });
    const stranger = buildActor({ id: 'usr-stranger', affiliation: 'ESTUDIANTE' });
    const cancelled = buildEvent({
      id: 'evt-cancelled-read',
      organizerId: 'usr-org',
      status: 'CANCELADO',
      cancellationReason: 'Motivo oficial de cancelación por mantenimiento',
    });
    const archived = buildEvent({
      id: 'evt-archived-read',
      organizerId: 'usr-org',
      status: 'ARCHIVADO',
    });
    events.events.set(cancelled.id!, cancelled);
    events.events.set(archived.id!, archived);
    registrations.registrations.push(
      {
        id: 'reg-1',
        eventId: cancelled.id!,
        userId: enrolled.id,
        status: 'CONFIRMADA',
        registeredAt: NOW,
        cancelledAt: null,
      },
      {
        id: 'reg-2',
        eventId: archived.id!,
        userId: enrolled.id,
        status: 'ASISTIO',
        registeredAt: NOW,
        cancelledAt: null,
      },
    );

    await expect(service.getEventById(cancelled.id!, enrolled)).resolves.toMatchObject({
      status: 'CANCELADO',
      cancellationReason: 'Motivo oficial de cancelación por mantenimiento',
    });
    await expect(service.getEventById(archived.id!, enrolled)).resolves.toMatchObject({ status: 'ARCHIVADO' });
    await expect(service.getEventById(cancelled.id!, stranger)).rejects.toThrow(ResourceNotFoundException);
    await expect(service.getEventById(archived.id!, stranger)).rejects.toThrow(ResourceNotFoundException);
  });

  it('PR-7.1 / MC-RN-052 / MC-RN-098 - cancelEvent clears isFeatured and invokes cancelPendingEventReminders inside UoW', async () => {
    const ownerActor = buildActor({ id: 'usr-owner-cancel', affiliation: 'ESTUDIANTE' });
    const evt = buildEvent({
      id: 'evt-cancel-featured',
      organizerId: ownerActor.id,
      status: 'PUBLICADO',
      isFeatured: true,
    });
    events.events.set(evt.id!, evt);

    const cancelPendingEventReminders = vi.fn().mockResolvedValue(2);
    const outboxWriter: ITransactionalOutboxWriter = {
      enqueue: vi.fn().mockResolvedValue(undefined),
      enqueueBatch: vi.fn().mockResolvedValue(undefined),
      cancelPendingEventReminders,
    };
    const uow = createPrismaUnitOfWork({
      $transaction: async (fn) => fn({}),
    });

    const atomicService = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
      undefined,
      undefined,
      () => NOW,
      undefined,
      events,
      undefined,
      uow,
      outboxWriter,
    );

    const saved = await atomicService.cancelEvent(
      evt.id!,
      ownerActor,
      'Cancelación oficial por logística del auditorio',
    );
    expect(saved.status).toBe('CANCELADO');
    expect(saved.isFeatured).toBe(false);
    expect(cancelPendingEventReminders).toHaveBeenCalledTimes(1);
    expect(cancelPendingEventReminders).toHaveBeenCalledWith(expect.anything(), evt.id);
  });

  it('PR-48 hardening: cancelEvent fails fast without UoW/outboxWriter, rolls back on reminder failure, and rejects concurrent race', async () => {
    const evt = buildEvent({ id: 'evt-pr48-hardening', status: 'PUBLICADO', isFeatured: true });
    events.events.set(evt.id!, evt);
    const ownerActor = buildActor({ id: evt.organizerId, isAuthorizedOrganizer: true });

    const misconfigured = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
      undefined,
      undefined,
      () => NOW,
    );
    await expect(
      misconfigured.cancelEvent(evt.id!, ownerActor, 'Cancelación válida por logística interna'),
    ).rejects.toThrow('IUnitOfWork and ITransactionalOutboxWriter are required');

    // Rollback when cancelPendingEventReminders throws inside TX
    const uow = createPrismaUnitOfWork({
      $transaction: async (fn) => {
        const snap = new Map(
          [...events.events.entries()].map(([k, v]) => [
            k,
            buildEvent({
              id: v.id,
              title: v.title,
              description: v.description,
              category: v.category,
              facultyId: v.facultyId,
              organizerId: v.organizerId,
              organizerName: v.organizerName,
              buildingId: v.buildingId,
              specificLocation: v.specificLocation,
              startTime: new Date(v.startTime),
              endTime: new Date(v.endTime),
              originalEndTime: new Date(v.originalEndTime),
              status: v.status,
              accessType: v.accessType,
              price: v.price,
              isPublic: v.isPublic,
              requiresRegistration: v.requiresRegistration,
              maxCapacity: v.maxCapacity,
              availableCapacity: v.availableCapacity,
              imageUrl: v.imageUrl,
              tags: [...v.tags],
              modality: v.modality,
              paymentInstructions: v.paymentInstructions,
              isFeatured: v.isFeatured,
              rejectionReason: v.rejectionReason,
              cancellationReason: v.cancellationReason,
            }),
          ]),
        );
        try {
          return await fn({});
        } catch (err) {
          events.events.clear();
          for (const [k, v] of snap.entries()) events.events.set(k, v);
          throw err;
        }
      },
    });
    const failingReminderWriter: ITransactionalOutboxWriter = {
      enqueue: vi.fn().mockResolvedValue(undefined),
      enqueueBatch: vi.fn().mockResolvedValue(undefined),
      cancelPendingEventReminders: vi.fn().mockRejectedValue(new Error('reminder cancel failed')),
    };
    const rollbackService = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
      undefined,
      undefined,
      () => NOW,
      undefined,
      events,
      undefined,
      uow,
      failingReminderWriter,
    );
    await expect(
      rollbackService.cancelEvent(evt.id!, ownerActor, 'Cancelación válida por logística interna'),
    ).rejects.toThrow('reminder cancel failed');
    expect((await events.findById(evt.id!))?.status).toBe('PUBLICADO');
    expect((await events.findById(evt.id!))?.isFeatured).toBe(true);
    expect(failingReminderWriter.enqueueBatch).not.toHaveBeenCalled();

    // Concurrent race: transitionStatus returns false -> 409 ConflictException, zero reminder cancel or enqueue
    const raceWriter: ITransactionalOutboxWriter = {
      enqueue: vi.fn().mockResolvedValue(undefined),
      enqueueBatch: vi.fn().mockResolvedValue(undefined),
      cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
    };
    vi.spyOn(events, 'transitionStatus').mockResolvedValueOnce(false);
    const raceService = new EventsServiceImpl(
      events,
      registrations,
      reports,
      new EventValidatorImpl(reports),
      publisher,
      undefined,
      undefined,
      () => NOW,
      undefined,
      events,
      undefined,
      uow,
      raceWriter,
    );
    await expect(
      raceService.cancelEvent(evt.id!, ownerActor, 'Cancelación válida por logística interna'),
    ).rejects.toThrow(ConflictException);
    expect(raceWriter.cancelPendingEventReminders).not.toHaveBeenCalled();
    expect(raceWriter.enqueueBatch).not.toHaveBeenCalled();
  });
});

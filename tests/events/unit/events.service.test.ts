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

  it('PR-4.1 - cancelAttendee es obligatorio y delega directamente en IRegistrationsService.cancelRegistration', async () => {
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

  it('cancela un evento del organizador y publica EVENT_CANCELLED', async () => {
    events.events.set(EVENT_ID, buildEvent());
    const cancelled = await service.cancelEvent(EVENT_ID, buildActor({ id: 'organizer-1' }), 'Fuerza mayor');
    expect(cancelled.status).toBe('CANCELADO');
    expect(cancelled.cancellationReason).toBe('Fuerza mayor');
    expect(publisher.published[0]?.type).toBe('EVENT_CANCELLED');
  });

  it('D-11 / RN-004 - cancelEvent rechaza motivo vacío o insuficiente y conserva estado/outbox intactos', async () => {
    events.events.set(EVENT_ID, buildEvent());
    await expect(service.cancelEvent(EVENT_ID, buildActor({ id: 'organizer-1' }), '')).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.cancelEvent(EVENT_ID, buildActor({ id: 'organizer-1' }), '   ')).rejects.toThrow(
      BadRequestException,
    );
    expect(events.events.get(EVENT_ID)?.status).toBe('PUBLICADO');
    expect(publisher.published).toHaveLength(0);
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

  it('RF-EVT-12, RNF-SEG-07 - valida pósters reales con sharp, rechaza SVG/cabeceras truncadas (400) y >5MB (413)', async () => {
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

  it('registra una denuncia válida', async () => {
    events.events.set(EVENT_ID, buildEvent());
    const reporter = buildActor();
    const report = await service.reportEvent(
      { eventId: EVENT_ID, reporterUserId: reporter.id, reason: 'INFORMACION_FALSA', description: null, status: 'RECIBIDO' },
      reporter,
    );
    expect(report.id).toBe('report-1');
  });

  it('oculta BORRADOR con 404 en registerAttendee y reportEvent para no propietarios', async () => {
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

  it('impide 409 sobrescritura ante approveEvent y rejectEvent concurrentes', async () => {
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

  it('cubre matriz de lectura y mutación para los estados vigentes del dominio sin REUBICACION_LOGISTICA_PENDIENTE', async () => {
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

  it('MC-EVT-RF-04A, MC-RN-049 - extiende exactamente +2h (y adyacente permitido), rechaza +2h01m, edificio inactivo y traslape', async () => {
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

    // Evento adyacente que comienza exactamente cuando terminaría la extensión (+2h) no traslapa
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

    // Traslape físico al extender un segundo evento hasta invadir evt-adjacent -> 422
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
    ).rejects.toThrow(BusinessRuleException);

    // Edificio inactivo bloquea ampliación
    events.buildings.set('BLQ-A', false);
    await expect(
      service.extendEvent(overlapTarget, new Date('2026-11-10T18:45:00.000Z'), owner),
    ).rejects.toThrow(BusinessRuleException);
  });

  it('D-24, MC-RN-059 - 3 reportes distintos mantienen el evento PUBLICADO y alertan únicamente a APROBADOR activos sin PII', async () => {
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

    // 4.º y 5.º reporte posteriores al cruce no re-notifican por el mismo cruce
    for (const extraId of ['rep-u4', 'rep-u5']) {
      await service.reportEvent(
        { eventId: EVENT_ID, reporterUserId: extraId, reason: 'SPAM_O_DUPLICADO', description: null, status: 'RECIBIDO' },
        buildActor({ id: extraId, email: `${extraId}@mail.escuelaing.edu.co` }),
      );
    }
    expect(notifications.notifications).toHaveLength(2);
    expect(publisher.published.filter((e) => e.type === 'EVENT_REPORT_THRESHOLD_REACHED')).toHaveLength(1);

    // Si moderación resuelve/desestima reportes bajando activos < 3 (de 5 a 2), volver a cruzar dispara una sola nueva alerta
    for (const r of reports.reports.slice(0, 3)) {
      await reports.resolve(r.id, 'DESESTIMADO', 'approver-1', 'Revisado');
    }
    await service.reportEvent(
      { eventId: EVENT_ID, reporterUserId: 'rep-u6', reason: 'SUPLANTACION', description: null, status: 'RECIBIDO' },
      buildActor({ id: 'rep-u6', email: 'rep-u6@mail.escuelaing.edu.co' }),
    );
    expect(notifications.notifications).toHaveLength(4);
    expect(publisher.published.filter((e) => e.type === 'EVENT_REPORT_THRESHOLD_REACHED')).toHaveLength(2);

    // Reportes posteriores tras re-cruce (rep-u7) tampoco duplican
    await service.reportEvent(
      { eventId: EVENT_ID, reporterUserId: 'rep-u7', reason: 'INFORMACION_FALSA', description: null, status: 'RECIBIDO' },
      buildActor({ id: 'rep-u7', email: 'rep-u7@mail.escuelaing.edu.co' }),
    );
    expect(notifications.notifications).toHaveLength(4);
  });

  it('impide alertas duplicadas ante reportes concurrentes en umbral 3 y bloquea traslapes físicos concurrentes al persistir', async () => {
    // 1. Concurrencia determinista en cruce 2 -> 3 y 4 simultáneos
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

    // 2. Concurrencia determinista en creación PUBLICADO sobre el mismo espacio y franja horaria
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

  it('D-03, MC-RN-047, MC-EVT-RF-04D - cambios horario/lugar regresan a revisión salvo PUBLICADOR/APROBADOR, impiden bajar cupo bajo confirmados y duplican limpio', async () => {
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

    // Reducir aforo bajo 3 inscritos -> 409 ConflictException
    await expect(service.updateEvent(EVENT_ID, { maxCapacity: 2 }, plainOwner)).rejects.toThrow(ConflictException);

    // Aumentar/reducir manteniendo >= 3 recalcula cupos disponibles sin perder inscritos
    const resized = await service.updateEvent(EVENT_ID, { maxCapacity: 6 }, plainOwner);
    expect(resized.maxCapacity).toBe(6);
    expect(resized.availableCapacity).toBe(3);
    expect(resized.status).toBe('PUBLICADO');

    // Cambio de fecha/lugar sin PUBLICADOR/APROBADOR -> regresa a PENDIENTE_APROBACION (D-03)
    const relocated = await service.updateEvent(
      EVENT_ID,
      { specificLocation: 'Auditorio Nuevo D-03' },
      plainOwner,
    );
    expect(relocated.status).toBe('PENDIENTE_APROBACION');

    // Evento de organizador con PUBLICADOR -> permanece PUBLICADO y emite EVENT_RESCHEDULED
    const pubEventId = 'evt-pub-d03';
    events.events.set(
      pubEventId,
      buildEvent({ id: pubEventId, organizerId: pubOwner.id, status: 'PUBLICADO', buildingId: 'BLQ-A' }),
    );
    const relocatedByPub = await service.relocateEvent(pubEventId, 'BLQ-B', 'Sala B-301', pubOwner);
    expect(relocatedByPub.status).toBe('PUBLICADO');
    expect(publisher.published.some((e) => e.type === 'EVENT_RESCHEDULED')).toBe(true);

    // Duplicación limpia con endsAt > startsAt > now y validación de edificio activo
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

  it('T2.2.1 & T2.2.2: approveEvent rechaza startTime <= now (400), carreras de modificación obsoleta y autoaprobación (403)', async () => {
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

    // Simula edición concurrente entre findById y transitionStatus que mueve startTime al pasado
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

  it('PR-3.3: coordina outboxWriter dentro de IUnitOfWork para create/extend/cancel/report y revierte atómicamente en fallo', async () => {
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

  it('MC-RN-045 / MC-RN-054 - updateEvent con submit=true reenvía eventos RECHAZADO y BORRADOR conservando UUID y validando fechas', async () => {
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

    // PUBLICADOR reenvía BORRADOR directamente a PUBLICADO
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

    // submit=true sobre PUBLICADO falla con 422
    await expect(atomicService.updateEvent(draftId, {}, pubOwner, { submit: true })).rejects.toThrow(
      InvalidStateException,
    );

    // submit=true con startTime <= now falla con 400 BusinessRuleException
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

    // H-1 & H-2: updateEvent con submit=true reenvía expectedSpace, requireActiveBuildingId y pendingProposalQuota al repositorio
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

    // Edificio inactivo bloquea edición de horario incluso manteniendo el mismo buildingId (H-1)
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
});

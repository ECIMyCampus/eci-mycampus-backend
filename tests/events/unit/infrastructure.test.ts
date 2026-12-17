import { Prisma, type PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ConsoleEmailAdapter } from '../../../src/modules/events/adapters/impl/console-email.adapter';
import { ResendEmailAdapter } from '../../../src/modules/events/adapters/impl/resend-email.adapter';
import { OutboxDeliveryError, type ResendEmailsClient } from '../../../src/modules/notifications';
import { EventNotificationListener } from '../../../src/modules/events/listeners/event-notification.listener';
import { InMemoryDomainEventPublisher } from '../../../src/modules/events/listeners/domain-event-publisher';
import { EventEntityMapper } from '../../../src/modules/events/mappers/event-entity.mapper';
import { PrismaEventReportRepository } from '../../../src/modules/events/repositories/prisma/prisma-event-report.repository';
import { PrismaEventRepository } from '../../../src/modules/events/repositories/prisma/prisma-event.repository';
import { NotificationStrategyFactory } from '../../../src/modules/events/services/notification/notification-strategy.factory';
import {
  EmailNotificationStrategy,
  LogNotificationStrategy,
} from '../../../src/modules/events/services/notification/notification.strategies';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';
import type { AppLogger } from '../../../src/shared/utils/logger';
import { buildEvent, EVENT_ID, NOW } from '../support/fixtures';

const fakeLogger = (): AppLogger => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('EventEntityMapper (Domain <-> Prisma)', () => {
  const mapper = new EventEntityMapper();

  it('convierte el Decimal de Prisma a string con 2 decimales y conserva el estado', () => {
    // Arrange
    const entity = {
      id: EVENT_ID,
      title: 'Feria',
      description: 'Feria de emprendimiento',
      category: 'CULTURAL',
      facultyId: null,
      organizerId: 'o1',
      organizerName: 'Bienestar',
      buildingId: 'BLQ-C',
      specificLocation: 'Plazoleta',
      startTime: NOW,
      endTime: NOW,
      originalEndTime: NOW,
      status: 'RECHAZADO',
      accessType: 'LIBRE',
      price: new Prisma.Decimal('15000.5'),
      isPublic: true,
      requiresRegistration: false,
      maxCapacity: null,
      availableCapacity: null,
      imageUrl: null,
      rejectionReason: 'Duplicado',
      cancellationReason: null,
      stateVersion: 0,
      pendingRescheduleNotice: false,
      tags: [] as string[],
      modality: 'PRESENCIAL',
      paymentInstructions: null,
      isFeatured: false,
      createdAt: NOW,
      updatedAt: NOW,
    } as const;
    // Act
    const event = mapper.toDomain(entity);
    // Assert
    expect(event.price).toBe('15000.50');
    expect(event.status).toBe('RECHAZADO');
    expect(event.rejectionReason).toBe('Duplicado');
  });

  it('genera datos de creación sin id y con precio Decimal', () => {
    // Act
    const data = mapper.toCreateData(buildEvent({ price: '12.30' }));
    // Assert
    expect(data).not.toHaveProperty('id');
    expect(data.price).toBeInstanceOf(Prisma.Decimal);
    expect(mapper.toStatusUpdateData(buildEvent())).toEqual({
      status: 'PUBLICADO',
      rejectionReason: null,
      cancellationReason: null,
    });
  });
});

describe('InMemoryDomainEventPublisher', () => {
  it('entrega el evento a los suscriptores y aísla sus fallos', async () => {
    // Arrange
    const logger = fakeLogger();
    const publisher = new InMemoryDomainEventPublisher(logger);
    const received: string[] = [];
    publisher.subscribe(() => {
      throw new Error('proveedor caído');
    });
    publisher.subscribe((e) => {
      received.push(e.type);
    });
    // Act
    publisher.publish({ type: 'EVENT_CANCELLED', eventId: 'e', eventTitle: 't', organizerId: 'o', occurredAt: NOW });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Assert
    expect(received).toEqual(['EVENT_CANCELLED']);
    expect(logger.error).toHaveBeenCalledOnce();
  });
});

describe('Estrategias de notificación', () => {
  it('EMAIL delega en el adaptador escapando HTML', async () => {
    // Arrange
    const adapter = { send: vi.fn(async () => {}) };
    // Act
    await new EmailNotificationStrategy(adapter).send({
      channel: 'EMAIL',
      recipient: 'a@b.co',
      subject: 'Hola',
      body: '<script>x</script>',
    });
    // Assert
    expect(adapter.send).toHaveBeenCalledWith({ to: 'a@b.co', subject: 'Hola', html: '<p>&lt;script&gt;x&lt;/script&gt;</p>' });
  });

  it('LOG y ConsoleEmailAdapter solo registran en el logger', async () => {
    // Arrange
    const logger = fakeLogger();
    // Act
    await new LogNotificationStrategy(logger).send({ channel: 'LOG', recipient: 'u1', subject: 's', body: 'b' });
    await new ConsoleEmailAdapter(logger).send({ to: 'a@b.co', subject: 's', html: 'h' });
    // Assert
    expect(logger.info).toHaveBeenCalledTimes(2);
  });

  it('PR-3.5: ResendEmailAdapter preserva HTML válido, sanea XSS sin doble escape desde EmailNotificationStrategy y usa identidad operacional para Idempotency-Key', async () => {
    const calls: Array<{ payload: { from: string; to: string; subject: string; html: string; text?: string }; options: { idempotencyKey?: string; signal?: AbortSignal } | undefined }> = [];
    const client: ResendEmailsClient = {
      emails: {
        send: async (payload, options) => {
          calls.push({ payload, options });
          return { data: { id: `re_ev_${calls.length}` }, error: null, headers: null };
        },
      },
    };

    const adapter = new ResendEmailAdapter('re_test_key', 'ECI <no-reply@ecimycampus.dev>', {
      sendTimeoutMs: 2_500,
      client,
    });

    // 1. HTML válido + texto opcional se preservan sin envolver en otro <p> ni escapar etiquetas seguras
    await adapter.send({
      to: 'asistente@mail.escuelaing.edu.co',
      subject: 'Reprogramación',
      html: '<p>Evento <strong>reprogramado</strong> a 20/12/2026, 1:30 p. m. (America/Bogota)</p>',
      text: 'Evento reprogramado a 20/12/2026, 1:30 p. m. (America/Bogota)',
      idempotencyKey: 'mc:v1:EVENT_RESCHEDULED:ev-1:u-1:sv3',
    });

    expect(calls[0]!.payload.html).toBe(
      '<p>Evento <strong>reprogramado</strong> a 20/12/2026, 1:30 p. m. (America/Bogota)</p>',
    );
    expect(calls[0]!.payload.text).toBe('Evento reprogramado a 20/12/2026, 1:30 p. m. (America/Bogota)');
    expect(calls[0]!.options?.idempotencyKey).toBe('mc:v1:EVENT_RESCHEDULED:ev-1:u-1:sv3');

    // 2. Flujo completo desde EmailNotificationStrategy hasta payload enviado a Resend (sin doble escape ni doble <p>)
    const strategy = new EmailNotificationStrategy(adapter);
    await strategy.send({
      channel: 'EMAIL',
      recipient: 'estudiante@mail.escuelaing.edu.co',
      subject: 'Aviso importante',
      body: 'Cambio "urgente" \'salón\' <script>alert(1)</script> & cupo',
    });

    expect(calls[1]!.payload.html).toBe(
      '<p>Cambio "urgente" \'salón\' &lt;script&gt;alert(1)&lt;/script&gt; &amp; cupo</p>',
    );
    expect(calls[1]!.payload.html).not.toContain('<script>');
    expect(calls[1]!.payload.html).not.toContain('<p><p>');
    expect(calls[1]!.payload.html).not.toContain('&amp;lt;');
    expect(calls[1]!.payload.html).not.toContain('&amp;quot;');
    // Sin idempotencyKey ni outboxId no inventa clave desde el contenido
    expect(calls[1]!.options?.idempotencyKey).toBeUndefined();

    // 3. Compatibilidad completa con EventNotificationListener + NotificationStrategyFactory
    const listener = new EventNotificationListener(
      new NotificationStrategyFactory([strategy]),
    );
    await listener.handle({
      type: 'REGISTRATION_CONFIRMED',
      eventId: 'ev-listener',
      eventTitle: 'Feria <script>xss()</script>',
      userId: 'u-listener',
      userEmail: 'u-listener@mail.escuelaing.edu.co',
      startTime: new Date('2026-12-20T18:30:00.000Z'),
      occurredAt: NOW,
    });
    expect(calls[2]!.payload.html).toBe(
      '<p>Tu inscripción a "Feria &lt;script&gt;xss()&lt;/script&gt;" quedó confirmada. Inicia el 20/12/2026, 1:30 p. m. (America/Bogota).</p>',
    );

    // 4. HTML directo con bypasses basados en entidades HTML, srcset y esquemas inseguros se sanea por parsing/allowlist
    await adapter.send({
      to: 'sec@mail.escuelaing.edu.co',
      subject: 'XSS test',
      html: [
        '<p onclick="evil()" onmouseover="evil2()">Hola ',
        '<img src="https://mycampus.escuelaing.edu.co/logo.png" srcset="javascript:alert(1)" onerror="alert(1)" alt="Logo">',
        '</p><script>alert(2)</script>',
        '<a href="javascript&colon;alert(3)">E1</a>',
        '<a href="javascript&Tab;:alert(4)">E2</a>',
        '<a href="  vbscript:msgbox(5)">E3</a>',
        '<a href="data:text/html,<script>alert(6)</script>">E4</a>',
        '<a href="https://mycampus.escuelaing.edu.co/events/1">Legítimo</a>',
      ].join(''),
    });
    expect(calls[3]!.payload.html).toBe(
      '<p>Hola <img src="https://mycampus.escuelaing.edu.co/logo.png" alt="Logo" /></p>' +
        '<a>E1</a><a>E2</a><a>E3</a><a>E4</a>' +
        '<a href="https://mycampus.escuelaing.edu.co/events/1">Legítimo</a>',
    );

    // 5. Idempotencia de misma operación vs dos operaciones legítimas con igual contenido
    await adapter.send({
      to: 'dup@mail.escuelaing.edu.co',
      subject: 'Confirmación',
      html: '<p>Mismo contenido</p>',
      outboxId: 'out-100',
    });
    await adapter.send({
      to: 'dup@mail.escuelaing.edu.co',
      subject: 'Confirmación',
      html: '<p>Mismo contenido</p>',
      outboxId: 'out-100',
    });
    await adapter.send({
      to: 'dup@mail.escuelaing.edu.co',
      subject: 'Confirmación',
      html: '<p>Mismo contenido</p>',
      outboxId: 'out-101',
    });
    await adapter.send({
      to: 'dup@mail.escuelaing.edu.co',
      subject: 'Confirmación',
      html: '<p>Mismo contenido</p>',
    });
    await adapter.send({
      to: 'dup@mail.escuelaing.edu.co',
      subject: 'Confirmación',
      html: '<p>Mismo contenido</p>',
    });

    expect(calls[4]!.options?.idempotencyKey).toBe('outbox:out-100');
    expect(calls[5]!.options?.idempotencyKey).toBe('outbox:out-100');
    expect(calls[6]!.options?.idempotencyKey).toBe('outbox:out-101');
    expect(calls[7]!.options?.idempotencyKey).toBeUndefined();
    expect(calls[8]!.options?.idempotencyKey).toBeUndefined();

    const failing422Adapter = new ResendEmailAdapter('re_test_key', 'no-reply@ecimycampus.dev', {
      client: {
        emails: {
          send: async () => ({
            data: null,
            error: { name: 'validation_error', statusCode: 422, message: 'Bad recipient' },
            headers: null,
          }),
        },
      },
    });
    await expect(
      failing422Adapter.send({ to: 'bad@x', subject: 'S', html: 'H' }),
    ).rejects.toBeInstanceOf(OutboxDeliveryError);
  });
});

describe('PrismaEventReportRepository (Bloqueo FOR UPDATE y orden de locks)', () => {
  it('createWithThresholdCheck y resolve bloquean primero la fila del evento antes de validar y mutar event_reports', async () => {
    const orderCreate: string[] = [];
    const orderResolve: string[] = [];

    const txCreate = {
      $executeRaw: vi.fn(async () => {
        orderCreate.push('lockEvent');
        return 1;
      }),
      event: {
        findUnique: vi.fn(async () => {
          orderCreate.push('checkEventStatus');
          return { status: 'PUBLICADO' };
        }),
      },
      eventReport: {
        count: vi.fn(async () => {
          orderCreate.push('countActive');
          return 2;
        }),
        create: vi.fn(async () => {
          orderCreate.push('insertReport');
          return {
            id: 'rep-3',
            eventId: EVENT_ID,
            reporterUserId: 'u-3',
            reason: 'INFORMACION_FALSA',
            description: null,
            status: 'RECIBIDO',
            reviewedBy: null,
            reviewedAt: null,
            resolutionNotes: null,
            createdAt: NOW,
          };
        }),
      },
    };

    const repoCreate = new PrismaEventReportRepository(
      {
        $transaction: vi.fn(async <T>(cb: (client: typeof txCreate) => Promise<T>) => cb(txCreate)),
      } as unknown as PrismaClient,
      new EventEntityMapper(),
    );
    const created = await repoCreate.createWithThresholdCheck({
      eventId: EVENT_ID,
      reporterUserId: 'u-3',
      reason: 'INFORMACION_FALSA',
      description: null,
      status: 'RECIBIDO',
    });
    expect(created.thresholdCrossed).toBe(true);
    expect(created.activeReportsCount).toBe(3);
    expect(orderCreate).toEqual(['lockEvent', 'checkEventStatus', 'countActive', 'insertReport']);

    const prismaResolveFindUnique = vi.fn().mockResolvedValue({ eventId: EVENT_ID });
    const txResolveReportFindUnique = vi.fn(async () => {
      orderResolve.push('validateReport');
      return { status: 'RECIBIDO' };
    });
    const txResolveUpdateMany = vi.fn(async () => {
      orderResolve.push('updateReport');
      return { count: 1 };
    });
    const txResolve = {
      $executeRaw: vi.fn(async () => {
        orderResolve.push('lockEvent');
        return 1;
      }),
      eventReport: {
        findUnique: txResolveReportFindUnique,
        updateMany: txResolveUpdateMany,
      },
    };
    const repoResolve = new PrismaEventReportRepository(
      {
        eventReport: { findUnique: prismaResolveFindUnique },
        $transaction: vi.fn(async <T>(cb: (client: typeof txResolve) => Promise<T>) => cb(txResolve)),
      } as unknown as PrismaClient,
      new EventEntityMapper(),
    );

    await repoResolve.resolve('rep-1', 'DESESTIMADO', 'mod-1', 'Cerrado');
    expect(orderResolve).toEqual(['lockEvent', 'validateReport', 'updateReport']);

    txResolveReportFindUnique.mockResolvedValueOnce({ status: 'RESUELTO' });
    await expect(repoResolve.resolve('rep-1', 'RESUELTO', 'mod-1', 'Ya resuelta')).rejects.toThrow(ConflictException);

    prismaResolveFindUnique.mockResolvedValueOnce(null);
    await expect(repoResolve.resolve('rep-missing', 'RESUELTO', 'mod-1', 'No existe')).rejects.toThrow(
      ResourceNotFoundException,
    );
  });

  it('T2.2.1 & T2.2.2: PrismaEventRepository.transitionStatus revalida autoaprobación (403) y startTime <= now (400) bajo lock', async () => {
    const txEventFindUnique = vi.fn();
    const txEventUpdateMany = vi.fn();
    const txEventFindFirst = vi.fn().mockResolvedValue(null);
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      event: {
        findUnique: txEventFindUnique,
        findFirst: txEventFindFirst,
        updateMany: txEventUpdateMany,
      },
    };
    const prismaMock = {
      $transaction: vi.fn(async <T>(cb: (client: typeof tx) => Promise<T>) => cb(tx)),
    } as unknown as PrismaClient;

    const repo = new PrismaEventRepository(prismaMock, new EventEntityMapper());
    const refNow = new Date('2026-12-10T10:00:00.000Z');
    const eventFuture = buildEvent({
      id: EVENT_ID,
      organizerId: 'org-1',
      status: 'PUBLICADO',
      startTime: new Date('2026-12-11T10:00:00.000Z'),
      endTime: new Date('2026-12-11T12:00:00.000Z'),
    });

    txEventFindUnique.mockResolvedValueOnce({
      status: 'PENDIENTE_APROBACION',
      organizerId: 'self-mod',
      buildingId: eventFuture.buildingId,
      specificLocation: eventFuture.specificLocation,
      startTime: eventFuture.startTime,
      endTime: eventFuture.endTime,
    });
    await expect(
      repo.transitionStatus(eventFuture, 'PENDIENTE_APROBACION', {
        enforceSpaceConflict: true,
        requireStartAfter: refNow,
        rejectSelfOrganizerId: 'self-mod',
      }),
    ).rejects.toThrow(ForbiddenException);

    txEventFindUnique.mockResolvedValueOnce({
      status: 'PENDIENTE_APROBACION',
      organizerId: 'org-1',
      buildingId: eventFuture.buildingId,
      specificLocation: eventFuture.specificLocation,
      startTime: refNow,
      endTime: eventFuture.endTime,
    });
    await expect(
      repo.transitionStatus(eventFuture, 'PENDIENTE_APROBACION', {
        enforceSpaceConflict: true,
        requireStartAfter: refNow,
        rejectSelfOrganizerId: 'other-mod',
      }),
    ).rejects.toThrow(BadRequestException);

    // Aprobación directa en repositorio sin rejectSelfOrganizerId falla rápido con 403
    await expect(
      repo.transitionStatus(eventFuture, 'PENDIENTE_APROBACION', {
        enforceSpaceConflict: true,
        requireStartAfter: refNow,
      }),
    ).rejects.toThrow(ForbiddenException);

    expect(txEventFindFirst).not.toHaveBeenCalled();
    expect(txEventUpdateMany).not.toHaveBeenCalled();
  });

  it('PR-2.2 revisión final: transitionStatus conserva rechazo con rejectSelfOrganizerId, condición BORRADOR y compatibilidad sin opciones', async () => {
    const txEventFindUnique = vi.fn();
    const txEventUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const txExecuteRaw = vi.fn().mockResolvedValue(1);
    const tx = {
      $executeRaw: txExecuteRaw,
      event: {
        findUnique: txEventFindUnique,
        findFirst: vi.fn().mockResolvedValue(null),
        updateMany: txEventUpdateMany,
      },
    };
    const rootUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prismaMock = {
      event: { updateMany: rootUpdateMany },
      $transaction: vi.fn(async <T>(cb: (client: typeof tx) => Promise<T>) => cb(tx)),
    } as unknown as PrismaClient;

    const repo = new PrismaEventRepository(prismaMock, new EventEntityMapper());
    const pendingRejected = buildEvent({
      id: EVENT_ID,
      organizerId: 'org-1',
      status: 'PENDIENTE_APROBACION',
      startTime: new Date('2026-12-11T10:00:00.000Z'),
      endTime: new Date('2026-12-11T12:00:00.000Z'),
    });
    pendingRejected.reject('Motivo de rechazo válido del comité.');

    // 1. Tercero APROBADOR rechaza propuesta pendiente: bloquea solo la fila (no espacio) y transiciona a RECHAZADO
    txEventFindUnique.mockResolvedValueOnce({
      status: 'PENDIENTE_APROBACION',
      organizerId: 'org-1',
      buildingId: pendingRejected.buildingId,
      specificLocation: pendingRejected.specificLocation,
      startTime: pendingRejected.startTime,
      endTime: pendingRejected.endTime,
    });
    const ok = await repo.transitionStatus(pendingRejected, 'PENDIENTE_APROBACION', {
      rejectSelfOrganizerId: 'other-mod',
    });
    expect(ok).toBe(true);
    expect(txExecuteRaw).toHaveBeenCalledTimes(1);
    expect(txEventUpdateMany).toHaveBeenCalledWith({
      where: { id: EVENT_ID, status: 'PENDIENTE_APROBACION' },
      data: {
        status: 'RECHAZADO',
        rejectionReason: 'Motivo de rechazo válido del comité.',
        cancellationReason: null,
        stateVersion: { increment: 1 },
      },
    });

    // 2. Autorrechazo en carrera concurrente (organizerId === rejectSelfOrganizerId) lanza 403 sin mutar
    txEventFindUnique.mockResolvedValueOnce({
      status: 'PENDIENTE_APROBACION',
      organizerId: 'self-mod',
      buildingId: pendingRejected.buildingId,
      specificLocation: pendingRejected.specificLocation,
      startTime: pendingRejected.startTime,
      endTime: pendingRejected.endTime,
    });
    await expect(
      repo.transitionStatus(pendingRejected, 'PENDIENTE_APROBACION', {
        rejectSelfOrganizerId: 'self-mod',
      }),
    ).rejects.toThrow(ForbiddenException);

    // 3. Condición BORRADOR para tercero no permite transición ni lanza 403 indebido incluso si expectedStatus='BORRADOR'
    txEventFindUnique.mockResolvedValueOnce({
      status: 'BORRADOR',
      organizerId: 'org-1',
      buildingId: pendingRejected.buildingId,
      specificLocation: pendingRejected.specificLocation,
      startTime: pendingRejected.startTime,
      endTime: pendingRejected.endTime,
    });
    const draftBlocked = await repo.transitionStatus(pendingRejected, 'BORRADOR', {
      rejectSelfOrganizerId: 'other-mod',
    });
    expect(draftBlocked).toBe(false);
    expect(txEventUpdateMany).toHaveBeenCalledTimes(1);

    // 4. Otros estados distintos de PENDIENTE_APROBACION devuelven false (409 en servicio) para terceros
    for (const nonPendingStatus of ['PUBLICADO', 'RECHAZADO', 'CANCELADO', 'ARCHIVADO'] as const) {
      txEventFindUnique.mockResolvedValueOnce({
        status: nonPendingStatus,
        organizerId: 'org-1',
        buildingId: pendingRejected.buildingId,
        specificLocation: pendingRejected.specificLocation,
        startTime: pendingRejected.startTime,
        endTime: pendingRejected.endTime,
      });
      await expect(
        repo.transitionStatus(pendingRejected, 'PENDIENTE_APROBACION', {
          rejectSelfOrganizerId: 'other-mod',
        }),
      ).resolves.toBe(false);
    }

    // 5. Llamador no-aprobación sin options conserva ruta atómica updateMany directa
    const legacyDirect = await repo.transitionStatus(pendingRejected, 'PENDIENTE_APROBACION');
    expect(legacyDirect).toBe(true);
    expect(rootUpdateMany).toHaveBeenCalledTimes(1);
  });

  it('createEventsModule omite envío de correo duplicado para REGISTRATION_CONFIRMED y conserva outbox único', async () => {
    const { buildApp } = await import('../../../src/app');
    const { createEventsModule } = await import('../../../src/modules/events');
    const { RegistrationsServiceImpl } = await import('../../../src/modules/registrations');
    const { NotificationsServiceImpl } = await import('../../../src/modules/notifications');
    const { InMemoryNotificationRepository } = await import('../../notifications/support/fixtures');
    const { InMemoryRegistrationRepository: InMemReg } = await import('../../registrations/support/fixtures');

    const logger = fakeLogger();
    const notifRepo = new InMemoryNotificationRepository();
    const notificationsService = new NotificationsServiceImpl(notifRepo);
    const regRepo = new InMemReg();
    const futureStart = new Date(Date.now() + 24 * 3_600_000);
    const futureEnd = new Date(futureStart.getTime() + 2 * 3_600_000);
    regRepo.events.push({
      id: EVENT_ID,
      title: 'Seminario Sin Duplicados',
      status: 'PUBLICADO',
      accessType: 'REGISTRO_PREVIO',
      requiresRegistration: true,
      facultyId: null,
      startTime: futureStart,
      endTime: futureEnd,
      maxCapacity: 10,
      availableCapacity: 10,
      organizerId: 'org-1',
    });
    const registrationsService = new RegistrationsServiceImpl(regRepo, notificationsService);

    const eventsModule = createEventsModule({
      prisma: {} as PrismaClient,
      logger,
      emailFrom: 'test@ecimycampus.dev',
      notificationsService,
      registrationsService,
    });

    const app = await buildApp(
      {
        nodeEnv: 'test',
        port: 0,
        databaseUrl: 'postgresql://unused',
        jwtSecret: 'test_secret_with_sufficient_length_123',
        corsOrigin: false,
        emailFrom: 'test@ecimycampus.dev',
      },
      () => ({ modules: [eventsModule], dispose: async () => {} }),
    );

    try {
      const token = app.jwt.sign({
        id: 'stu-nodup',
        email: 'stu.nodup@mail.escuelaing.edu.co',
        fullName: 'Estudiante Nodup',
        role: 'ESTUDIANTE',
      });
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/events/${EVENT_ID}/register`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(201);

      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(notifRepo.notifications).toHaveLength(1);
      expect(notifRepo.outbox).toHaveLength(1);
      expect(notifRepo.outbox[0]).toMatchObject({
        destination: 'stu.nodup@mail.escuelaing.edu.co',
        subject: 'Inscripción Confirmada',
      });
      expect(logger.info).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('[email:dev] Correo simulado'),
      );
    } finally {
      await app.close();
    }
  });

  it('PR-3.2: PrismaEventRepository.update aplica atomicUpdate sobre el estado bloqueado FOR UPDATE sin perder cambios concurrentes', async () => {
    const txEventUpdate = vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: EVENT_ID,
      title: data.title,
      description: data.description,
      category: 'ACADEMICO',
      facultyId: null,
      organizerId: 'org-1',
      organizerName: 'Organizador',
      buildingId: data.buildingId,
      specificLocation: data.specificLocation,
      startTime: new Date('2026-12-20T10:00:00.000Z'),
      endTime: new Date('2026-12-20T13:00:00.000Z'),
      originalEndTime: new Date('2026-12-20T12:00:00.000Z'),
      status: data.status,
      accessType: 'REGISTRO_PREVIO',
      price: new Prisma.Decimal('0.00'),
      isPublic: true,
      requiresRegistration: true,
      maxCapacity: data.maxCapacity,
      availableCapacity: data.availableCapacity,
      imageUrl: null,
      rejectionReason: null,
      cancellationReason: null,
      stateVersion: 0,
      pendingRescheduleNotice: false,
      tags: [] as string[],
      modality: 'PRESENCIAL',
      paymentInstructions: null,
      isFeatured: false,
      createdAt: NOW,
      updatedAt: NOW,
    }));

    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      building: {
        findFirst: vi.fn().mockResolvedValue({ id: 'bld-uuid-1', isActive: true }),
      },
      eventRegistration: {
        count: vi.fn().mockResolvedValue(4),
      },
      event: {
        findUnique: vi.fn().mockResolvedValue({
          id: EVENT_ID,
          title: 'Título original',
          description: 'Descripción extendida concurrentemente',
          category: 'ACADEMICO',
          facultyId: null,
          organizerId: 'org-1',
          organizerName: 'Organizador',
          buildingId: 'bld-uuid-1',
          specificLocation: 'Aula 101',
          startTime: new Date('2026-12-20T10:00:00.000Z'),
          endTime: new Date('2026-12-20T13:00:00.000Z'),
          originalEndTime: new Date('2026-12-20T12:00:00.000Z'),
          status: 'PUBLICADO',
          accessType: 'REGISTRO_PREVIO',
          price: new Prisma.Decimal('0.00'),
          isPublic: true,
          requiresRegistration: true,
          maxCapacity: 10,
          availableCapacity: 6,
          imageUrl: null,
          rejectionReason: null,
          cancellationReason: null,
          tags: [] as string[],
          modality: 'PRESENCIAL',
          paymentInstructions: null,
          isFeatured: false,
          createdAt: NOW,
          updatedAt: NOW,
        }),
        findFirst: vi.fn().mockResolvedValue(null),
        update: txEventUpdate,
      },
    };
    const prismaMock = {
      $transaction: vi.fn(async <T>(cb: (client: typeof tx) => Promise<T>) => cb(tx)),
    } as unknown as PrismaClient;

    const repo = new PrismaEventRepository(prismaMock, new EventEntityMapper());
    const staleDraft = buildEvent({
      id: EVENT_ID,
      status: 'PENDIENTE_APROBACION',
      endTime: new Date('2026-12-20T12:00:00.000Z'),
      maxCapacity: 5,
      availableCapacity: 5,
    });

    const saved = await repo.update(EVENT_ID, staleDraft, {
      syncCapacity: true,
      rejectTerminalStates: true,
      atomicUpdate: {
        updates: { maxCapacity: 5 },
        canPublishDirectly: false,
        now: NOW,
      },
    });

    expect(saved.status).toBe('PUBLICADO');
    expect(saved.endTime).toEqual(new Date('2026-12-20T13:00:00.000Z'));
    expect(saved.maxCapacity).toBe(5);
    expect(saved.availableCapacity).toBe(1);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);

    await expect(
      repo.update(EVENT_ID, staleDraft, {
        syncCapacity: true,
        rejectTerminalStates: true,
        atomicUpdate: {
          updates: { maxCapacity: 3 },
          canPublishDirectly: false,
          now: NOW,
        },
      }),
    ).rejects.toThrow(ConflictException);
  });
});


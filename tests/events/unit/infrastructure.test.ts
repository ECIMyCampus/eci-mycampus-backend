import { Prisma, type PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ConsoleEmailAdapter } from '../../../src/modules/events/adapters/impl/console-email.adapter';
import { InMemoryDomainEventPublisher } from '../../../src/modules/events/listeners/domain-event-publisher';
import { EventEntityMapper } from '../../../src/modules/events/mappers/event-entity.mapper';
import { PrismaEventReportRepository } from '../../../src/modules/events/repositories/prisma/prisma-event-report.repository';
import {
  EmailNotificationStrategy,
  LogNotificationStrategy,
} from '../../../src/modules/events/services/notification/notification.strategies';
import { ConflictException, ResourceNotFoundException } from '../../../src/shared/errors/app.exception';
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
});


import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { createModerationModule } from '../../../src/modules/moderation';
import {
  NotificationsServiceImpl,
  PrismaTransactionalOutboxWriter,
} from '../../../src/modules/notifications';
import { createQaModule } from '../../../src/modules/qa';
import { createAdminPermissionsModule, createUsersModule } from '../../../src/modules/users';
import {
  OutboxPartialIdempotencyException,
  type ITransactionalOutboxWriter,
  type TransactionalNotificationDraft,
} from '../../../src/shared/application/outbox';
import { TransactionContext, type IUnitOfWork } from '../../../src/shared/application/unit-of-work';
import { ForbiddenException } from '../../../src/shared/errors/app.exception';
import {
  InvalidTransactionContextError,
  createPrismaUnitOfWork,
} from '../../../src/shared/persistence/prisma-transaction';
import { InMemoryNotificationRepository } from '../support/fixtures';

class ForgedTx extends TransactionContext {}

function makeDraft(overrides: Partial<TransactionalNotificationDraft> = {}): TransactionalNotificationDraft {
  return {
    recipientId: 'user-1',
    eventType: 'EVENT_APPROVED',
    idempotencyKey: 'mc:v1:EVENT_APPROVED:evt-1:user-1:sv1',
    title: 'Evento aprobado',
    message: 'Tu evento fue aprobado.',
    notificationType: 'EVENT_APPROVED',
    linkUrl: '/events/evt-1',
    channel: 'EMAIL',
    email: 'user1@mail.escuelaing.edu.co',
    payload: { eventId: 'evt-1' },
    ...overrides,
  };
}

describe('PrismaTransactionalOutboxWriter & Cross-Table Idempotency (PR-3.3)', () => {
  it('rechaza TransactionContext falsificado o cerrado antes de tocar Prisma', async () => {
    const prisma = { $transaction: vi.fn() } as unknown as PrismaClient;
    const writer = new PrismaTransactionalOutboxWriter(prisma);

    await expect(writer.enqueue(new ForgedTx(), makeDraft())).rejects.toThrow(
      InvalidTransactionContextError,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('inserta ambos registros con maxRetries = 5 por defecto y deduplica claves repetidas en un mismo lote', async () => {
    const inAppCreateMany = vi.fn().mockResolvedValue({ count: 1 });
    const outboxCreateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = {
      inAppNotification: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany: inAppCreateMany,
        count: vi.fn().mockResolvedValue(1),
      },
      notificationOutbox: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany: outboxCreateMany,
        count: vi.fn().mockResolvedValue(1),
      },
    };
    const prisma = {
      $transaction: vi.fn(async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx)),
    } as unknown as PrismaClient;

    const uow = createPrismaUnitOfWork(prisma);
    const writer = new PrismaTransactionalOutboxWriter(prisma);

    await uow.execute(async (txCtx) => {
      await writer.enqueueBatch(txCtx, [makeDraft(), makeDraft()]);
    });

    expect(inAppCreateMany).toHaveBeenCalledTimes(1);
    expect(outboxCreateMany).toHaveBeenCalledTimes(1);
    const outboxRows = outboxCreateMany.mock.calls[0]![0].data as Array<Record<string, unknown>>;
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]!.maxRetries).toBe(5);
    expect(outboxRows[0]!.eventType).toBe('EVENT_APPROVED');
    expect(outboxRows[0]!.idempotencyKey).toBe('mc:v1:EVENT_APPROVED:evt-1:user-1:sv1');
  });

  it('lanza OutboxPartialIdempotencyException (409) y aborta si existe clave parcial solo en InApp o solo en Outbox', async () => {
    const inAppCreateMany = vi.fn();
    const outboxCreateMany = vi.fn();
    const inAppFindMany = vi.fn().mockResolvedValue([{ idempotencyKey: 'mc:v1:EVENT_APPROVED:evt-1:user-1:sv1' }]);
    const outboxFindMany = vi.fn().mockResolvedValue([]);
    const tx = {
      inAppNotification: { findMany: inAppFindMany, createMany: inAppCreateMany },
      notificationOutbox: { findMany: outboxFindMany, createMany: outboxCreateMany },
    };
    const prisma = {
      $transaction: vi.fn(async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx)),
    } as unknown as PrismaClient;

    const uow = createPrismaUnitOfWork(prisma);
    const writer = new PrismaTransactionalOutboxWriter(prisma);

    await expect(
      uow.execute(async (txCtx) => {
        await writer.enqueue(txCtx, makeDraft());
      }),
    ).rejects.toThrow(OutboxPartialIdempotencyException);
    expect(inAppCreateMany).not.toHaveBeenCalled();
    expect(outboxCreateMany).not.toHaveBeenCalled();

    inAppFindMany.mockResolvedValueOnce([]);
    outboxFindMany.mockResolvedValueOnce([{ idempotencyKey: 'mc:v1:EVENT_APPROVED:evt-1:user-1:sv1' }]);
    await expect(
      uow.execute(async (txCtx) => {
        await writer.enqueue(txCtx, makeDraft());
      }),
    ).rejects.toThrow(OutboxPartialIdempotencyException);
  });

  it('lanza OutboxPartialIdempotencyException si las cantidades insertadas divergen post-insert para forzar rollback', async () => {
    const tx = {
      inAppNotification: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      notificationOutbox: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx)),
    } as unknown as PrismaClient;

    const uow = createPrismaUnitOfWork(prisma);
    const writer = new PrismaTransactionalOutboxWriter(prisma);

    await expect(
      uow.execute(async (txCtx) => {
        await writer.enqueue(txCtx, makeDraft());
      }),
    ).rejects.toThrow(OutboxPartialIdempotencyException);
  });

  it('no inserta duplicados si la clave ya existe de forma consistente en ambas tablas', async () => {
    const key = 'mc:v1:EVENT_APPROVED:evt-1:user-1:sv1';
    const inAppCreateMany = vi.fn();
    const outboxCreateMany = vi.fn();
    const tx = {
      inAppNotification: {
        findMany: vi.fn().mockResolvedValue([{ idempotencyKey: key }]),
        createMany: inAppCreateMany,
      },
      notificationOutbox: {
        findMany: vi.fn().mockResolvedValue([{ idempotencyKey: key }]),
        createMany: outboxCreateMany,
      },
    };
    const prisma = {
      $transaction: vi.fn(async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx)),
    } as unknown as PrismaClient;

    const uow = createPrismaUnitOfWork(prisma);
    const writer = new PrismaTransactionalOutboxWriter(prisma);

    await uow.execute(async (txCtx) => {
      await writer.enqueue(txCtx, makeDraft({ idempotencyKey: key }));
    });

    expect(inAppCreateMany).not.toHaveBeenCalled();
    expect(outboxCreateMany).not.toHaveBeenCalled();
  });

  it('InMemoryNotificationRepository usa maxRetries = 5 por defecto y NotificationsServiceImpl delega en IUnitOfWork', async () => {
    const repo = new InMemoryNotificationRepository();
    await repo.createOutboxMessage({
      recipientId: 'user-1',
      subject: 'Prueba',
      content: 'Contenido',
    });
    expect(repo.outbox[0]!.maxRetries).toBe(5);

    const enqueued: TransactionalNotificationDraft[] = [];
    const uow = createPrismaUnitOfWork({
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
    });
    const writer = {
      enqueue: vi.fn(async (_tx: TransactionContext, draft: TransactionalNotificationDraft) => {
        enqueued.push(draft);
      }),
      enqueueBatch: vi.fn(),
    };

    const service = new NotificationsServiceImpl(repo, uow, writer);
    await service.enqueueNotification({
      userId: 'user-1',
      title: 'Título',
      message: 'Mensaje',
      type: 'INFO',
      email: 'u@mail.escuelaing.edu.co',
    });

    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.recipientId).toBe('user-1');
    expect(enqueued[0]!.idempotencyKey).toContain(':user-1:');
  });

  it('H-4: soporta createInApp=false, createOutbox=false, ambos desactivados e idempotencia de reintento sin falsos 409', async () => {
    const inAppFindMany = vi.fn().mockResolvedValue([]);
    const outboxFindMany = vi.fn().mockResolvedValue([]);
    const inAppCreateMany = vi.fn().mockResolvedValue({ count: 1 });
    const outboxCreateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = {
      inAppNotification: { findMany: inAppFindMany, createMany: inAppCreateMany, count: vi.fn() },
      notificationOutbox: { findMany: outboxFindMany, createMany: outboxCreateMany, count: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx)),
    } as unknown as PrismaClient;

    const uow = createPrismaUnitOfWork(prisma);
    const writer = new PrismaTransactionalOutboxWriter(prisma);

    // 1. createInApp=false -> solo notificationOutbox
    await uow.execute(async (txCtx) => {
      await writer.enqueueBatch(txCtx, [makeDraft({ idempotencyKey: 'k-outbox-only', createInApp: false })]);
    });
    expect(inAppFindMany).not.toHaveBeenCalled();
    expect(inAppCreateMany).not.toHaveBeenCalled();
    expect(outboxCreateMany).toHaveBeenCalledTimes(1);

    // Reintento createInApp=false -> ya existe en outbox -> no duplica ni falla
    outboxFindMany.mockResolvedValueOnce([{ idempotencyKey: 'k-outbox-only' }]);
    await uow.execute(async (txCtx) => {
      await writer.enqueueBatch(txCtx, [makeDraft({ idempotencyKey: 'k-outbox-only', createInApp: false })]);
    });
    expect(outboxCreateMany).toHaveBeenCalledTimes(1);

    // 2. createOutbox=false -> solo inAppNotification
    inAppFindMany.mockClear();
    outboxFindMany.mockClear();
    inAppCreateMany.mockClear();
    outboxCreateMany.mockClear();

    await uow.execute(async (txCtx) => {
      await writer.enqueueBatch(txCtx, [makeDraft({ idempotencyKey: 'k-inapp-only', createOutbox: false })]);
    });
    expect(outboxFindMany).not.toHaveBeenCalled();
    expect(outboxCreateMany).not.toHaveBeenCalled();
    expect(inAppCreateMany).toHaveBeenCalledTimes(1);

    inAppFindMany.mockResolvedValueOnce([{ idempotencyKey: 'k-inapp-only' }]);
    await uow.execute(async (txCtx) => {
      await writer.enqueueBatch(txCtx, [makeDraft({ idempotencyKey: 'k-inapp-only', createOutbox: false })]);
    });
    expect(inAppCreateMany).toHaveBeenCalledTimes(1);

    // 3. Ambos desactivados -> valida TransactionContext pero no toca tablas
    inAppFindMany.mockClear();
    outboxFindMany.mockClear();
    inAppCreateMany.mockClear();
    outboxCreateMany.mockClear();

    await expect(
      writer.enqueueBatch(new ForgedTx(), [
        makeDraft({ idempotencyKey: 'k-none', createInApp: false, createOutbox: false }),
      ]),
    ).rejects.toThrow(InvalidTransactionContextError);

    await uow.execute(async (txCtx) => {
      await writer.enqueueBatch(txCtx, [
        makeDraft({ idempotencyKey: 'k-none', createInApp: false, createOutbox: false }),
      ]);
    });
    expect(inAppFindMany).not.toHaveBeenCalled();
    expect(outboxFindMany).not.toHaveBeenCalled();
    expect(inAppCreateMany).not.toHaveBeenCalled();
    expect(outboxCreateMany).not.toHaveBeenCalled();
  });

  it('H-4: rechaza explícitamente claves repetidas incompatibles dentro del mismo lote y revierte la transacción', async () => {
    const businessWrites: string[] = [];
    const committedWrites: string[] = [];
    const inAppCreateMany = vi.fn().mockResolvedValue({ count: 1 });
    const outboxCreateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = {
      inAppNotification: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany: inAppCreateMany,
        count: vi.fn().mockResolvedValue(1),
      },
      notificationOutbox: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany: outboxCreateMany,
        count: vi.fn().mockResolvedValue(1),
      },
    };
    const prisma = {
      $transaction: vi.fn(async <T>(fn: (client: typeof tx) => Promise<T>) => {
        const snapshotLen = businessWrites.length;
        try {
          const result = await fn(tx);
          committedWrites.push(...businessWrites.slice(snapshotLen));
          return result;
        } catch (err) {
          businessWrites.length = snapshotLen;
          throw err;
        }
      }),
    } as unknown as PrismaClient;

    const uow = createPrismaUnitOfWork(prisma);
    const writer = new PrismaTransactionalOutboxWriter(prisma);

    // Misma clave con combinación incompatible de flags -> 409 OutboxPartialIdempotencyException + rollback sin insertar
    await expect(
      uow.execute(async (txCtx) => {
        businessWrites.push('mut-1');
        await writer.enqueueBatch(txCtx, [
          makeDraft({ idempotencyKey: 'dup-conflict', createInApp: true, createOutbox: false }),
          makeDraft({ idempotencyKey: 'dup-conflict', createInApp: false, createOutbox: true }),
        ]);
      }),
    ).rejects.toThrow(OutboxPartialIdempotencyException);

    // Misma clave con distinto contenido/payload -> también rechaza antes de escribir
    await expect(
      uow.execute(async (txCtx) => {
        businessWrites.push('mut-2');
        await writer.enqueueBatch(txCtx, [
          makeDraft({ idempotencyKey: 'dup-payload', payload: { step: 1, tag: 'a' } }),
          makeDraft({ idempotencyKey: 'dup-payload', payload: { step: 2, tag: 'a' } }),
        ]);
      }),
    ).rejects.toThrow(OutboxPartialIdempotencyException);

    expect(businessWrites).toEqual([]);
    expect(committedWrites).toEqual([]);
    expect(inAppCreateMany).not.toHaveBeenCalled();
    expect(outboxCreateMany).not.toHaveBeenCalled();

    // Claves repetidas estrictamente compatibles (ej. distinto orden de propiedades en payload) sí deduplican
    await uow.execute(async (txCtx) => {
      businessWrites.push('mut-ok');
      await writer.enqueueBatch(txCtx, [
        makeDraft({ idempotencyKey: 'dup-compat', payload: { a: 1, b: 2 } }),
        makeDraft({ idempotencyKey: 'dup-compat', payload: { b: 2, a: 1 } }),
      ]);
    });
    expect(committedWrites).toEqual(['mut-ok']);
    expect(inAppCreateMany).toHaveBeenCalledTimes(1);
    expect(outboxCreateMany).toHaveBeenCalledTimes(1);
  });

  it('H-4: claves distintas por canal dentro del mismo lote comparten transacción y revierten atómicamente en fallo', async () => {
    const committed: string[] = [];
    const tx = {
      inAppNotification: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
        count: vi.fn().mockResolvedValue(1),
      },
      notificationOutbox: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany: vi.fn().mockRejectedValue(new Error('OUTBOX_FAILURE')),
        count: vi.fn().mockResolvedValue(0),
      },
    };
    const prisma = {
      $transaction: vi.fn(async <T>(fn: (client: typeof tx) => Promise<T>) => {
        const res = await fn(tx);
        committed.push('ok');
        return res;
      }),
    } as unknown as PrismaClient;

    const uow = createPrismaUnitOfWork(prisma);
    const writer = new PrismaTransactionalOutboxWriter(prisma);

    await expect(
      uow.execute(async (txCtx) => {
        await writer.enqueueBatch(txCtx, [
          makeDraft({ idempotencyKey: 'k-chan-inapp', createInApp: true, createOutbox: false }),
          makeDraft({ idempotencyKey: 'k-chan-outbox', createInApp: false, createOutbox: true }),
        ]);
      }),
    ).rejects.toThrow('OUTBOX_FAILURE');
    expect(committed).toEqual([]);
  });

  it('H-3: fábricas de Moderation, QA y Users auto-instancian UoW/Outbox con { prisma } y reutilizan dependencias explícitas', async () => {
    const outboxCreatedInDefaultTx: unknown[] = [];
    const defaultTx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      event: {
        findUnique: vi.fn().mockResolvedValue({
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Evento H3',
          status: 'PUBLICADO',
          organizerId: 'org-h3',
          organizer: { email: 'org@escuelaing.edu.co' },
          buildingId: 'BLQ-A',
          specificLocation: 'Salón 101',
          startTime: new Date(Date.now() + 86_400_000),
          endTime: new Date(Date.now() + 90_000_000),
          modality: 'PRESENCIAL',
          stateVersion: 1,
          pendingRescheduleNotice: false,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: { create: vi.fn().mockResolvedValue({}) },
      eventQuestion: {
        create: vi.fn().mockResolvedValue({
          id: 'q-h3',
          eventId: 'evt-h3',
          userId: 'user-asker',
          authorName: 'Asker',
          question: '¿Hora?',
          answer: null,
          answeredBy: null,
          answeredAt: null,
          isPublic: true,
          createdAt: new Date(),
        }),
      },
      inAppNotification: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
        count: vi.fn().mockResolvedValue(1),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      notificationOutbox: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany: vi.fn(async (args: unknown) => {
          outboxCreatedInDefaultTx.push(args);
          return { count: 1 };
        }),
        count: vi.fn().mockResolvedValue(1),
      },
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          email: `${where.id}@escuelaing.edu.co`,
          passwordHash: null,
          microsoftOid: null,
          microsoftTenantId: null,
          lastLoginAt: null,
          role: where.id === 'admin-h3' ? 'ADMIN' : 'DOCENTE',
          affiliation: 'PERSONAL',
          isActive: true,
          isEmailVerified: true,
          failedLoginAttempts: 0,
          lockedUntil: null,
          tokenVersion: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          capabilities: where.id === 'admin-h3' ? [{ capability: 'ADMINISTRADOR' }] : [],
          profile: {
            userId: where.id,
            fullName: where.id,
            facultyId: null,
            academicProgram: null,
            semester: null,
            interests: [],
            avatarUrl: null,
            useMicrosoftPhoto: true,
            emailReminders: true,
            isAuthorizedOrganizer: where.id === 'admin-h3',
            habeasDataAcceptedAt: new Date(),
            dataConsentVersion: null,
            dataConsentAt: null,
          },
        })),
        update: vi.fn().mockResolvedValue({
          id: '22222222-2222-4222-8222-222222222222',
          email: '22222222-2222-4222-8222-222222222222@escuelaing.edu.co',
          passwordHash: null,
          microsoftOid: null,
          microsoftTenantId: null,
          lastLoginAt: null,
          role: 'DOCENTE',
          affiliation: 'PERSONAL',
          isActive: false,
          isEmailVerified: true,
          failedLoginAttempts: 0,
          lockedUntil: null,
          tokenVersion: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
          capabilities: [],
          profile: {
            userId: '22222222-2222-4222-8222-222222222222',
            fullName: 'Docente',
            facultyId: null,
            academicProgram: null,
            semester: null,
            interests: [],
            avatarUrl: null,
            useMicrosoftPhoto: true,
            emailReminders: true,
            isAuthorizedOrganizer: false,
            habeasDataAcceptedAt: new Date(),
            dataConsentVersion: null,
            dataConsentAt: null,
          },
        }),
      },
      userCapability: { count: vi.fn().mockResolvedValue(1) },
      refreshToken: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    };

    const prismaTransactionSpy = vi.fn(async <T>(fn: (client: typeof defaultTx) => Promise<T>) => fn(defaultTx));
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const mockPrisma = {
      $transaction: prismaTransactionSpy,
      event: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'evt-h3',
          title: 'Evento H3',
          status: 'PUBLICADO',
          organizerId: 'org-h3',
          organizer: { email: 'org@escuelaing.edu.co' },
          buildingId: 'BLQ-A',
          specificLocation: 'Salón 101',
          startTime: new Date(Date.now() + 86_400_000),
          endTime: new Date(Date.now() + 90_000_000),
        }),
      },
    } as unknown as PrismaClient;

    // 1. Inicialización solo con { prisma } activa UoW + Outbox en QA (pregunta guarda en Outbox dentro de TX)
    const { serializerCompiler, validatorCompiler } = await import('fastify-type-provider-zod');
    const qaMod = createQaModule({ prisma: mockPrisma });
    const Fastify = (await import('fastify')).default;
    const qaApp = Fastify();
    qaApp.setValidatorCompiler(validatorCompiler);
    qaApp.setSerializerCompiler(serializerCompiler);
    qaApp.decorateRequest('actor', null);
    qaApp.addHook('onRequest', async (req) => {
      req.actor = {
        id: 'user-asker',
        email: 'a@mail.escuelaing.edu.co',
        fullName: 'Asker',
        affiliation: 'ESTUDIANTE',
        permissions: [],
        tokenVersion: 0,
        role: 'ESTUDIANTE',
        facultyId: null,
        isAuthorizedOrganizer: false,
      };
    });
    await qaApp.register(qaMod.routes, { prefix: qaMod.prefix });
    const askRes = await qaApp.inject({
      method: 'POST',
      url: '/api/v1/qa/events/11111111-1111-4111-8111-111111111111/questions',
      payload: { question: '¿Tiene registro de entrada?' },
    });
    expect(askRes.statusCode).toBe(201);
    expect(prismaTransactionSpy).toHaveBeenCalledTimes(1);
    expect(outboxCreatedInDefaultTx).toHaveLength(1);
    await qaApp.close();

    // 2. Inicialización solo con { prisma } activa UoW en Users (desactivación ejecuta TX y audita dentro de $transaction)
    prismaTransactionSpy.mockClear();
    const usersMod = createUsersModule(mockPrisma, logger);
    const usersApp = Fastify();
    usersApp.setValidatorCompiler(validatorCompiler);
    usersApp.setSerializerCompiler(serializerCompiler);
    usersApp.decorateRequest('actor', null);
    usersApp.addHook('onRequest', async (req) => {
      req.actor = {
        id: 'admin-h3',
        email: 'admin@escuelaing.edu.co',
        fullName: 'Admin H3',
        affiliation: 'PERSONAL',
        permissions: ['ADMINISTRADOR'],
        tokenVersion: 0,
        role: 'ADMIN',
        facultyId: null,
        isAuthorizedOrganizer: true,
      };
    });
    await usersApp.register(usersMod.routes, { prefix: usersMod.prefix });
    const deactDefaultRes = await usersApp.inject({
      method: 'PATCH',
      url: '/api/v1/users/admin/22222222-2222-4222-8222-222222222222/status',
      payload: { isActive: false, reason: 'Suspensión de prueba para validar UoW por defecto.' },
    });
    expect(deactDefaultRes.statusCode).toBe(200);
    expect(prismaTransactionSpy).toHaveBeenCalledTimes(1);
    await usersApp.close();

    // 3. Inicialización con dependencias explícitas en Moderation, QA y Users no crea instancias duplicadas ni llama $transaction por defecto
    prismaTransactionSpy.mockClear();
    const explicitTxCalls: string[] = [];
    const customInnerUow = createPrismaUnitOfWork({
      $transaction: async <T>(fn: (client: typeof defaultTx) => Promise<T>) => fn(defaultTx),
    });
    const customUow: IUnitOfWork = {
      execute: async (work, opts) => {
        explicitTxCalls.push('uow');
        return customInnerUow.execute(work, opts);
      },
    };
    const customWriter: ITransactionalOutboxWriter = {
      enqueue: vi.fn(),
      enqueueBatch: vi.fn(),
    };

    const modExplicit = createModerationModule({
      prisma: mockPrisma,
      unitOfWork: customUow,
      outboxWriter: customWriter,
    });
    const qaExplicit = createQaModule({
      prisma: mockPrisma,
      unitOfWork: customUow,
      outboxWriter: customWriter,
    });
    const usersExplicit = createUsersModule(mockPrisma, logger, {
      unitOfWork: customUow,
      outboxWriter: customWriter,
    });
    const adminPermExplicit = createAdminPermissionsModule(mockPrisma, logger, {
      unitOfWork: customUow,
      outboxWriter: customWriter,
    });

    expect(modExplicit.prefix).toBe('/api/v1/moderation');
    expect(qaExplicit.prefix).toBe('/api/v1/qa');
    expect(usersExplicit.prefix).toBe('/api/v1/users');
    expect(adminPermExplicit.prefix).toBe('/api/v1/admin/users');

    const qaExplicitApp = Fastify();
    qaExplicitApp.setValidatorCompiler(validatorCompiler);
    qaExplicitApp.setSerializerCompiler(serializerCompiler);
    qaExplicitApp.decorateRequest('actor', null);
    qaExplicitApp.addHook('onRequest', async (req) => {
      req.actor = {
        id: 'user-asker',
        email: 'a@mail.escuelaing.edu.co',
        fullName: 'Asker',
        affiliation: 'ESTUDIANTE',
        permissions: [],
        tokenVersion: 0,
        role: 'ESTUDIANTE',
        facultyId: null,
        isAuthorizedOrganizer: false,
      };
    });
    await qaExplicitApp.register(qaExplicit.routes, { prefix: qaExplicit.prefix });
    qaExplicitApp.setErrorHandler((err, _req, rep) => {
      if (err instanceof ForbiddenException) return rep.status(403).send({ error: err.message });
      return rep.status(500).send({ error: err instanceof Error ? err.message : 'err' });
    });
    await qaExplicitApp.inject({
      method: 'POST',
      url: '/api/v1/qa/events/11111111-1111-4111-8111-111111111111/questions',
      payload: { question: '¿Con UoW explícito?' },
    });
    expect(explicitTxCalls).toEqual(['uow']);
    expect(customWriter.enqueue).toHaveBeenCalledTimes(1);
    expect(prismaTransactionSpy).not.toHaveBeenCalled();
    await qaExplicitApp.close();
  });
});

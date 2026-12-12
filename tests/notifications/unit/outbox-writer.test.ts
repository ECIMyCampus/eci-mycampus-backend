import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  NotificationsServiceImpl,
  PrismaTransactionalOutboxWriter,
} from '../../../src/modules/notifications';
import {
  OutboxPartialIdempotencyException,
  type TransactionalNotificationDraft,
} from '../../../src/shared/application/outbox';
import { TransactionContext } from '../../../src/shared/application/unit-of-work';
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
});

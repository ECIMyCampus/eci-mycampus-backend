import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { PrismaModerationRepository } from '../../../src/modules/moderation/repositories/prisma/prisma-moderation.repository';

function createPrismaTransactionMock() {
  const eventUpdateMany = vi.fn();
  const reportUpdateMany = vi.fn();
  const auditCreate = vi.fn();

  const tx = {
    event: { updateMany: eventUpdateMany },
    eventReport: { updateMany: reportUpdateMany },
    auditLog: { create: auditCreate },
  };

  const prisma = {
    $transaction: vi.fn(async <T>(cb: (client: typeof tx) => Promise<T>) => cb(tx)),
  } as unknown as PrismaClient;

  return { prisma, eventUpdateMany, reportUpdateMany, auditCreate };
}

describe('PrismaModerationRepository (Atomic Transitions & Transactions)', () => {
  it('approveProposal actualiza únicamente cuando status es PENDIENTE_APROBACION y audita si count === 1', async () => {
    const { prisma, eventUpdateMany, auditCreate } = createPrismaTransactionMock();
    eventUpdateMany.mockResolvedValue({ count: 1 });
    const repo = new PrismaModerationRepository(prisma);

    const updated = await repo.approveProposal('evt-1', {
      actorId: 'mod-1',
      action: 'PROPOSAL_APPROVED',
      targetEntity: 'Event',
      targetId: 'evt-1',
      payload: { title: 'Test' },
      ipAddress: '127.0.0.1',
    });

    expect(updated).toBe(true);
    expect(eventUpdateMany).toHaveBeenCalledWith({
      where: { id: 'evt-1', status: 'PENDIENTE_APROBACION' },
      data: { status: 'PUBLICADO' },
    });
    expect(auditCreate).toHaveBeenCalledTimes(1);
  });

  it('approveProposal y rejectProposal retornan false sin auditar cuando count === 0', async () => {
    const { prisma, eventUpdateMany, auditCreate } = createPrismaTransactionMock();
    eventUpdateMany.mockResolvedValue({ count: 0 });
    const repo = new PrismaModerationRepository(prisma);

    const approved = await repo.approveProposal('evt-1', {
      actorId: 'mod-1',
      action: 'PROPOSAL_APPROVED',
      targetEntity: 'Event',
      targetId: 'evt-1',
      payload: {},
      ipAddress: '127.0.0.1',
    });
    const rejected = await repo.rejectProposal('evt-1', 'Motivo suficiente', {
      actorId: 'mod-2',
      action: 'PROPOSAL_REJECTED',
      targetEntity: 'Event',
      targetId: 'evt-1',
      payload: {},
      ipAddress: '127.0.0.1',
    });

    expect(approved).toBe(false);
    expect(rejected).toBe(false);
    expect(eventUpdateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'evt-1', status: 'PENDIENTE_APROBACION' },
      data: { status: 'RECHAZADO', rejectionReason: 'Motivo suficiente' },
    });
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('resolveReport filtra estados abiertos (RECIBIDO, EN_REVISION), omite cancelación si count === 0 y propaga fallo para rollback', async () => {
    const { prisma, eventUpdateMany, reportUpdateMany, auditCreate } = createPrismaTransactionMock();
    const repo = new PrismaModerationRepository(prisma);

    reportUpdateMany.mockResolvedValueOnce({ count: 0 });
    const lostRace = await repo.resolveReport('rep-1', 'RESUELTO', 'mod-1', 'Notas', {
      cancelEventId: 'evt-1',
      audit: {
        actorId: 'mod-1',
        action: 'EVENT_TAKEN_DOWN_BY_MODERATION',
        targetEntity: 'Event',
        targetId: 'evt-1',
        payload: {},
        ipAddress: '127.0.0.1',
      },
    });
    expect(lostRace).toBe(false);
    expect(reportUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'rep-1', status: { in: ['RECIBIDO', 'EN_REVISION'] } },
      }),
    );
    expect(eventUpdateMany).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();

    // Si falla la auditoría tras actualizar el reporte y cancelar el evento, $transaction rechaza para ejecutar rollback.
    reportUpdateMany.mockResolvedValueOnce({ count: 1 });
    eventUpdateMany.mockResolvedValueOnce({ count: 1 });
    auditCreate.mockRejectedValueOnce(new Error('audit write failure'));

    await expect(
      repo.resolveReport('rep-2', 'RESUELTO', 'mod-1', 'Notas', {
        cancelEventId: 'evt-2',
        audit: {
          actorId: 'mod-1',
          action: 'EVENT_TAKEN_DOWN_BY_MODERATION',
          targetEntity: 'Event',
          targetId: 'evt-2',
          payload: {},
          ipAddress: '127.0.0.1',
        },
      }),
    ).rejects.toThrow('audit write failure');
  });
});

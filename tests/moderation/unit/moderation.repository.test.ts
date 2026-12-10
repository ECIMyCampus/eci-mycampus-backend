import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { PrismaModerationRepository } from '../../../src/modules/moderation/repositories/prisma/prisma-moderation.repository';
import { BusinessRuleException } from '../../../src/shared/errors/app.exception';

function createPrismaTransactionMock() {
  const eventUpdateMany = vi.fn();
  const eventFindUnique = vi.fn();
  const eventFindFirst = vi.fn().mockResolvedValue(null);
  const reportUpdateMany = vi.fn();
  const reportFindUnique = vi.fn().mockResolvedValue({ status: 'RECIBIDO' });
  const auditCreate = vi.fn();
  const executeRaw = vi.fn().mockResolvedValue(1);
  const prismaEventFindUnique = vi.fn().mockResolvedValue({
    buildingId: 'BLQ-A',
    specificLocation: 'Auditorio A',
  });
  const prismaReportFindUnique = vi.fn().mockResolvedValue({
    eventId: 'evt-1',
  });

  const tx = {
    $executeRaw: executeRaw,
    event: { updateMany: eventUpdateMany, findUnique: eventFindUnique, findFirst: eventFindFirst },
    eventReport: { updateMany: reportUpdateMany, findUnique: reportFindUnique },
    auditLog: { create: auditCreate },
  };

  const prisma = {
    event: { findUnique: prismaEventFindUnique },
    eventReport: { findUnique: prismaReportFindUnique },
    $transaction: vi.fn(async <T>(cb: (client: typeof tx) => Promise<T>) => cb(tx)),
  } as unknown as PrismaClient;

  return {
    prisma,
    prismaEventFindUnique,
    prismaReportFindUnique,
    eventUpdateMany,
    eventFindUnique,
    eventFindFirst,
    reportUpdateMany,
    reportFindUnique,
    auditCreate,
    executeRaw,
  };
}

describe('PrismaModerationRepository (Atomic Transitions & Transactions)', () => {
  it('approveProposal bloquea espacio, valida estado y ausencia de traslapes, actualiza a PUBLICADO y audita', async () => {
    const { prisma, eventFindUnique, eventFindFirst, eventUpdateMany, auditCreate, executeRaw } =
      createPrismaTransactionMock();
    eventFindUnique.mockResolvedValue({
      status: 'PENDIENTE_APROBACION',
      buildingId: 'BLQ-A',
      specificLocation: 'Auditorio A',
      startTime: new Date('2026-12-20T10:00:00.000Z'),
      endTime: new Date('2026-12-20T12:00:00.000Z'),
    });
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
    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(eventFindFirst).toHaveBeenCalledTimes(1);
    expect(eventUpdateMany).toHaveBeenCalledWith({
      where: { id: 'evt-1', status: 'PENDIENTE_APROBACION' },
      data: { status: 'PUBLICADO' },
    });
    expect(auditCreate).toHaveBeenCalledTimes(1);
  });

  it('approveProposal rechaza con 422 si detecta traslape dentro de la transacción bloqueada sin auditar', async () => {
    const { prisma, eventFindUnique, eventFindFirst, eventUpdateMany, auditCreate } = createPrismaTransactionMock();
    eventFindUnique.mockResolvedValue({
      status: 'PENDIENTE_APROBACION',
      buildingId: 'BLQ-A',
      specificLocation: 'Auditorio A',
      startTime: new Date('2026-12-20T10:00:00.000Z'),
      endTime: new Date('2026-12-20T12:00:00.000Z'),
    });
    eventFindFirst.mockResolvedValue({
      id: 'evt-existing',
      title: 'Conflicto concurrente',
      startTime: new Date('2026-12-20T11:00:00.000Z'),
      endTime: new Date('2026-12-20T13:00:00.000Z'),
    });
    const repo = new PrismaModerationRepository(prisma);

    await expect(
      repo.approveProposal('evt-1', {
        actorId: 'mod-1',
        action: 'PROPOSAL_APPROVED',
        targetEntity: 'Event',
        targetId: 'evt-1',
        payload: { title: 'Test' },
        ipAddress: '127.0.0.1',
      }),
    ).rejects.toThrow(BusinessRuleException);
    expect(eventUpdateMany).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('approveProposal y rejectProposal retornan false sin auditar cuando count === 0 o estado no es pendiente', async () => {
    const { prisma, eventFindUnique, eventUpdateMany, auditCreate } = createPrismaTransactionMock();
    eventFindUnique
      .mockResolvedValueOnce({
        status: 'PUBLICADO',
        buildingId: 'BLQ-A',
        specificLocation: 'Auditorio A',
        startTime: new Date('2026-12-20T10:00:00.000Z'),
        endTime: new Date('2026-12-20T12:00:00.000Z'),
      })
      .mockResolvedValueOnce({
        status: 'PENDIENTE_APROBACION',
        buildingId: 'BLQ-A',
        specificLocation: 'Auditorio A',
        startTime: new Date('2026-12-20T10:00:00.000Z'),
        endTime: new Date('2026-12-20T12:00:00.000Z'),
      });
    eventUpdateMany.mockResolvedValue({ count: 0 });
    const repo = new PrismaModerationRepository(prisma);

    const approvedNotPending = await repo.approveProposal('evt-1', {
      actorId: 'mod-1',
      action: 'PROPOSAL_APPROVED',
      targetEntity: 'Event',
      targetId: 'evt-1',
      payload: {},
      ipAddress: '127.0.0.1',
    });
    const approvedLostRace = await repo.approveProposal('evt-1', {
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

    expect(approvedNotPending).toBe(false);
    expect(approvedLostRace).toBe(false);
    expect(rejected).toBe(false);
    expect(eventUpdateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'evt-1', status: 'PENDIENTE_APROBACION' },
      data: { status: 'RECHAZADO', rejectionReason: 'Motivo suficiente' },
    });
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('resolveReport adquiere FOR UPDATE sobre el evento antes de revalidar y mutar event_reports, revierte ante estados terminales y propaga fallo para rollback', async () => {
    const { prisma, eventUpdateMany, eventFindUnique, reportUpdateMany, reportFindUnique, auditCreate, executeRaw } =
      createPrismaTransactionMock();
    const callOrder: string[] = [];
    executeRaw.mockImplementation(async () => {
      callOrder.push('lockEvent');
      return 1;
    });
    reportFindUnique.mockImplementation(async () => {
      callOrder.push('validateReport');
      return { status: 'RECIBIDO' };
    });
    reportUpdateMany.mockImplementation(async () => {
      callOrder.push('updateReport');
      return { count: 0 };
    });
    const repo = new PrismaModerationRepository(prisma);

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
    expect(lostRace).toBe('REPORT_CONFLICT');
    expect(callOrder).toEqual(['lockEvent', 'validateReport', 'updateReport']);
    expect(reportUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'rep-1', status: { in: ['RECIBIDO', 'EN_REVISION'] } },
      }),
    );
    expect(eventUpdateMany).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();

    // Si tras bloquear el evento la denuncia ya fue cerrada en paralelo -> REPORT_CONFLICT sin mutar ni auditar
    reportFindUnique.mockResolvedValueOnce({ status: 'DESESTIMADO' });
    const alreadyClosedUnderLock = await repo.resolveReport('rep-closed', 'DESESTIMAR' as unknown as 'DESESTIMADO', 'mod-1', 'Notas');
    expect(alreadyClosedUnderLock).toBe('REPORT_CONFLICT');
    expect(auditCreate).not.toHaveBeenCalled();

    // Evento ya CANCELADO -> revierte transición del reporte y devuelve EVENT_TERMINAL sin auditar
    reportUpdateMany.mockResolvedValueOnce({ count: 1 });
    eventUpdateMany.mockResolvedValueOnce({ count: 0 });
    eventFindUnique.mockResolvedValueOnce({ status: 'CANCELADO' });
    expect(
      await repo.resolveReport('rep-cancel', 'RESUELTO', 'mod-1', 'Notas', {
        cancelEventId: 'evt-cancel',
        audit: {
          actorId: 'mod-1',
          action: 'EVENT_TAKEN_DOWN_BY_MODERATION',
          targetEntity: 'Event',
          targetId: 'evt-cancel',
          payload: {},
          ipAddress: '127.0.0.1',
        },
      }),
    ).toBe('EVENT_TERMINAL');
    expect(auditCreate).not.toHaveBeenCalled();

    // Evento ARCHIVADO -> revierte transición del reporte y devuelve EVENT_TERMINAL sin auditar
    reportUpdateMany.mockResolvedValueOnce({ count: 1 });
    eventUpdateMany.mockResolvedValueOnce({ count: 0 });
    eventFindUnique.mockResolvedValueOnce({ status: 'ARCHIVADO' });
    expect(
      await repo.resolveReport('rep-arch', 'RESUELTO', 'mod-1', 'Notas', {
        cancelEventId: 'evt-arch',
        audit: {
          actorId: 'mod-1',
          action: 'EVENT_TAKEN_DOWN_BY_MODERATION',
          targetEntity: 'Event',
          targetId: 'evt-arch',
          payload: {},
          ipAddress: '127.0.0.1',
        },
      }),
    ).toBe('EVENT_TERMINAL');
    expect(auditCreate).not.toHaveBeenCalled();

    // Evento inexistente -> revierte transición del reporte y devuelve EVENT_NOT_FOUND sin auditar
    reportUpdateMany.mockResolvedValueOnce({ count: 1 });
    eventUpdateMany.mockResolvedValueOnce({ count: 0 });
    eventFindUnique.mockResolvedValueOnce(null);
    expect(
      await repo.resolveReport('rep-missing', 'RESUELTO', 'mod-1', 'Notas', {
        cancelEventId: 'evt-missing',
        audit: {
          actorId: 'mod-1',
          action: 'EVENT_TAKEN_DOWN_BY_MODERATION',
          targetEntity: 'Event',
          targetId: 'evt-missing',
          payload: {},
          ipAddress: '127.0.0.1',
        },
      }),
    ).toBe('EVENT_NOT_FOUND');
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

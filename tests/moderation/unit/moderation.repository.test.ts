import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { PrismaModerationRepository } from '../../../src/modules/moderation/repositories/prisma/prisma-moderation.repository';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
} from '../../../src/shared/errors/app.exception';
import { createPrismaUnitOfWork } from '../../../src/shared/persistence/prisma-transaction';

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
  const prismaEventFindMany = vi.fn().mockResolvedValue([]);
  const prismaEventCount = vi.fn().mockResolvedValue(0);
  const prismaReportFindUnique = vi.fn().mockResolvedValue({
    eventId: 'evt-1',
  });
  const prismaReportFindMany = vi.fn().mockResolvedValue([]);

  const tx = {
    $executeRaw: executeRaw,
    event: { updateMany: eventUpdateMany, findUnique: eventFindUnique, findFirst: eventFindFirst },
    eventReport: { updateMany: reportUpdateMany, findUnique: reportFindUnique },
    auditLog: { create: auditCreate },
  };

  const prisma = {
    event: { findUnique: prismaEventFindUnique, findMany: prismaEventFindMany, count: prismaEventCount },
    eventReport: { findUnique: prismaReportFindUnique, findMany: prismaReportFindMany },
    $transaction: vi.fn(async <T>(cb: (client: typeof tx) => Promise<T>) => cb(tx)),
  } as unknown as PrismaClient;

  return {
    prisma,
    prismaEventFindUnique,
    prismaEventFindMany,
    prismaEventCount,
    prismaReportFindUnique,
    prismaReportFindMany,
    eventUpdateMany,
    eventFindUnique,
    eventFindFirst,
    reportUpdateMany,
    reportFindUnique,
    auditCreate,
    executeRaw,
  };
}

const FUTURE_START = new Date(Date.now() + 10 * 86_400_000);
const FUTURE_END = new Date(FUTURE_START.getTime() + 7_200_000);
const CONFLICT_START = new Date(FUTURE_START.getTime() + 3_600_000);
const CONFLICT_END = new Date(CONFLICT_START.getTime() + 7_200_000);

describe('PrismaModerationRepository (Atomic Transitions & Transactions)', () => {
  it('approveProposal bloquea espacio, valida estado y ausencia de traslapes, actualiza a PUBLICADO y audita', async () => {
    const { prisma, eventFindUnique, eventFindFirst, eventUpdateMany, auditCreate, executeRaw } =
      createPrismaTransactionMock();
    eventFindUnique.mockResolvedValue({
      status: 'PENDIENTE_APROBACION',
      organizerId: 'org-1',
      buildingId: 'BLQ-A',
      specificLocation: 'Auditorio A',
      startTime: FUTURE_START,
      endTime: FUTURE_END,
    });
    eventUpdateMany.mockResolvedValue({ count: 1 });
    const repo = new PrismaModerationRepository(prisma);

    const updated = await repo.approveProposal(
      'evt-1',
      { approverId: 'mod-1' },
      {
        actorId: 'mod-1',
        action: 'PROPOSAL_APPROVED',
        targetEntity: 'Event',
        targetId: 'evt-1',
        payload: { title: 'Test' },
        ipAddress: '127.0.0.1',
      },
    );

    expect(updated).toBe(true);
    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(eventFindFirst).toHaveBeenCalledTimes(1);
    expect(eventUpdateMany).toHaveBeenCalledWith({
      where: { id: 'evt-1', status: 'PENDIENTE_APROBACION' },
      data: { status: 'PUBLICADO', pendingRescheduleNotice: false, stateVersion: { increment: 1 } },
    });
    expect(auditCreate).toHaveBeenCalledTimes(1);
  });

  it('approveProposal rechaza con 422 si detecta traslape dentro de la transacción bloqueada sin auditar', async () => {
    const { prisma, eventFindUnique, eventFindFirst, eventUpdateMany, auditCreate } = createPrismaTransactionMock();
    eventFindUnique.mockResolvedValue({
      status: 'PENDIENTE_APROBACION',
      organizerId: 'org-1',
      buildingId: 'BLQ-A',
      specificLocation: 'Auditorio A',
      startTime: FUTURE_START,
      endTime: FUTURE_END,
    });
    eventFindFirst.mockResolvedValue({
      id: 'evt-existing',
      title: 'Conflicto concurrente',
      startTime: CONFLICT_START,
      endTime: CONFLICT_END,
    });
    const repo = new PrismaModerationRepository(prisma);

    await expect(
      repo.approveProposal(
        'evt-1',
        { approverId: 'mod-1' },
        {
          actorId: 'mod-1',
          action: 'PROPOSAL_APPROVED',
          targetEntity: 'Event',
          targetId: 'evt-1',
          payload: { title: 'Test' },
          ipAddress: '127.0.0.1',
        },
      ),
    ).rejects.toThrow(BusinessRuleException);
    expect(eventUpdateMany).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('approveProposal y rejectProposal retornan false sin auditar cuando count === 0 o estado no es pendiente', async () => {
    const { prisma, eventFindUnique, eventUpdateMany, auditCreate } = createPrismaTransactionMock();
    eventFindUnique
      .mockResolvedValueOnce({
        status: 'PUBLICADO',
        organizerId: 'org-1',
        buildingId: 'BLQ-A',
        specificLocation: 'Auditorio A',
        startTime: FUTURE_START,
        endTime: FUTURE_END,
      })
      .mockResolvedValueOnce({
        status: 'PENDIENTE_APROBACION',
        organizerId: 'org-1',
        buildingId: 'BLQ-A',
        specificLocation: 'Auditorio A',
        startTime: FUTURE_START,
        endTime: FUTURE_END,
      })
      .mockResolvedValueOnce({
        status: 'PENDIENTE_APROBACION',
        organizerId: 'org-1',
        buildingId: 'BLQ-A',
        specificLocation: 'Auditorio A',
        startTime: FUTURE_START,
        endTime: FUTURE_END,
      });
    eventUpdateMany.mockResolvedValue({ count: 0 });
    const repo = new PrismaModerationRepository(prisma);

    const approvedNotPending = await repo.approveProposal(
      'evt-1',
      { approverId: 'mod-1' },
      {
        actorId: 'mod-1',
        action: 'PROPOSAL_APPROVED',
        targetEntity: 'Event',
        targetId: 'evt-1',
        payload: {},
        ipAddress: '127.0.0.1',
      },
    );
    const approvedLostRace = await repo.approveProposal(
      'evt-1',
      { approverId: 'mod-1' },
      {
        actorId: 'mod-1',
        action: 'PROPOSAL_APPROVED',
        targetEntity: 'Event',
        targetId: 'evt-1',
        payload: {},
        ipAddress: '127.0.0.1',
      },
    );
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
      data: { status: 'RECHAZADO', rejectionReason: 'Motivo suficiente', stateVersion: { increment: 1 } },
    });
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('rejectProposal revalida rejectSelfOrganizerId bajo FOR UPDATE y lanza 403 antes de mutar o auditar', async () => {
    const { prisma, eventFindUnique, eventUpdateMany, auditCreate } = createPrismaTransactionMock();
    eventFindUnique.mockResolvedValueOnce({
      title: 'Propuesta propia',
      status: 'PENDIENTE_APROBACION',
      organizerId: 'self-mod',
      organizer: { email: 'self@escuelaing.edu.co' },
      buildingId: 'BLQ-A',
      specificLocation: 'Salón 101',
      startTime: FUTURE_START,
      endTime: FUTURE_END,
      modality: 'PRESENCIAL',
      stateVersion: 1,
      pendingRescheduleNotice: false,
    });
    const repo = new PrismaModerationRepository(prisma);

    await expect(
      repo.rejectProposal(
        'evt-self-reject',
        'Intento de autorrechazo concurrente.',
        {
          actorId: 'self-mod',
          action: 'PROPOSAL_REJECTED',
          targetEntity: 'Event',
          targetId: 'evt-self-reject',
          payload: {},
          ipAddress: '127.0.0.1',
        },
        { rejectSelfOrganizerId: 'self-mod' },
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(eventUpdateMany).not.toHaveBeenCalled();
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

    // Dentro de un TransactionContext externo (UnitOfWork), EVENT_TERMINAL DEBE lanzar ConflictException
    // en lugar de tragar AbortReportTransaction para que PostgreSQL haga rollback completo de event_reports.
    const uow = createPrismaUnitOfWork(prisma);
    reportUpdateMany.mockResolvedValueOnce({ count: 1 });
    eventUpdateMany.mockResolvedValueOnce({ count: 0 });
    eventFindUnique.mockResolvedValueOnce({ status: 'CANCELADO' });
    await expect(
      uow.execute((tx) =>
        repo.resolveReport(
          'rep-cancel',
          'RESUELTO',
          'mod-1',
          'Notas',
          { cancelEventId: 'evt-cancel' },
          tx,
        ),
      ),
    ).rejects.toThrow(ConflictException);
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

  it('T2.2.1 & T2.2.2: approveProposal revalida autoaprobación (403), startTime <= now (400) y concurrencia de horario bajo bloqueo', async () => {
    const refNow = new Date('2026-12-10T12:00:00.000Z');
    const { prisma, eventFindUnique, eventUpdateMany, eventFindFirst, auditCreate } = createPrismaTransactionMock();
    const repo = new PrismaModerationRepository(prisma);

    // Autoaprobación detectada bajo lock dentro de la transacción SIN pasar audit -> 403
    eventFindUnique.mockResolvedValueOnce({
      status: 'PENDIENTE_APROBACION',
      organizerId: 'mod-self',
      buildingId: 'BLQ-A',
      specificLocation: 'Auditorio A',
      startTime: new Date('2026-12-12T12:00:00.000Z'),
      endTime: new Date('2026-12-12T14:00:00.000Z'),
    });
    await expect(repo.approveProposal('evt-self', { approverId: 'mod-self', now: refNow })).rejects.toThrow(
      ForbiddenException,
    );

    // Incluso si audit.actorId indica otro usuario, options.approverId === organizerId sigue rechazando con 403
    eventFindUnique.mockResolvedValueOnce({
      status: 'PENDIENTE_APROBACION',
      organizerId: 'mod-self',
      buildingId: 'BLQ-A',
      specificLocation: 'Auditorio A',
      startTime: new Date('2026-12-12T12:00:00.000Z'),
      endTime: new Date('2026-12-12T14:00:00.000Z'),
    });
    await expect(
      repo.approveProposal(
        'evt-self',
        { approverId: 'mod-self', now: refNow },
        {
          actorId: 'other-actor-in-audit',
          action: 'PROPOSAL_APPROVED',
          targetEntity: 'Event',
          targetId: 'evt-self',
          payload: {},
          ipAddress: '127.0.0.1',
        },
      ),
    ).rejects.toThrow(ForbiddenException);

    // approverId vacío o solo espacios falla rápido con 403 sin depender de validación de servicio
    await expect(repo.approveProposal('evt-self', { approverId: '   ', now: refNow })).rejects.toThrow(
      ForbiddenException,
    );

    // startTime === now -> 400 sin consultar traslapes ni mutar
    eventFindUnique.mockResolvedValueOnce({
      status: 'PENDIENTE_APROBACION',
      organizerId: 'org-1',
      buildingId: 'BLQ-A',
      specificLocation: 'Auditorio A',
      startTime: refNow,
      endTime: new Date(refNow.getTime() + 7_200_000),
    });
    await expect(
      repo.approveProposal(
        'evt-now',
        { approverId: 'mod-1', now: refNow },
        {
          actorId: 'mod-1',
          action: 'PROPOSAL_APPROVED',
          targetEntity: 'Event',
          targetId: 'evt-now',
          payload: {},
          ipAddress: '127.0.0.1',
        },
      ),
    ).rejects.toThrow(BadRequestException);

    // startTime < now -> 400
    eventFindUnique.mockResolvedValueOnce({
      status: 'PENDIENTE_APROBACION',
      organizerId: 'org-1',
      buildingId: 'BLQ-A',
      specificLocation: 'Auditorio A',
      startTime: new Date(refNow.getTime() - 1),
      endTime: new Date(refNow.getTime() + 7_200_000),
    });
    await expect(repo.approveProposal('evt-past', { approverId: 'mod-1', now: refNow })).rejects.toThrow(
      BadRequestException,
    );

    // Modificación concurrente de horario a otro instante futuro -> retorna false (409 en servicio)
    eventFindUnique.mockResolvedValueOnce({
      status: 'PENDIENTE_APROBACION',
      organizerId: 'org-1',
      buildingId: 'BLQ-A',
      specificLocation: 'Auditorio A',
      startTime: new Date('2026-12-15T10:00:00.000Z'),
      endTime: new Date('2026-12-15T12:00:00.000Z'),
    });
    const stale = await repo.approveProposal(
      'evt-stale',
      {
        approverId: 'mod-1',
        now: refNow,
        expectedStartTime: new Date('2026-12-12T10:00:00.000Z'),
        expectedEndTime: new Date('2026-12-12T12:00:00.000Z'),
      },
      {
        actorId: 'mod-1',
        action: 'PROPOSAL_APPROVED',
        targetEntity: 'Event',
        targetId: 'evt-stale',
        payload: {},
        ipAddress: '127.0.0.1',
      },
    );
    expect(stale).toBe(false);
    expect(eventFindFirst).not.toHaveBeenCalled();
    expect(eventUpdateMany).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('T2.2.3: findPendingProposals y countPendingProposals filtran urgency en SQL antes de skip/take con frontera exacta de 48h', async () => {
    const refNow = new Date('2026-12-10T10:00:00.000Z');
    const cutoff = new Date(refNow.getTime() + 48 * 60 * 60 * 1000);
    const createdAt = new Date('2026-12-09T10:00:00.000Z');

    const { prisma, prismaEventFindMany, prismaEventCount } = createPrismaTransactionMock();
    prismaEventFindMany.mockResolvedValueOnce([
      {
        id: 'prop-alta-edge',
        title: 'Borde Exacto 48h',
        description: 'Justo en 48h',
        category: 'ACADEMICO',
        organizerId: 'org-1',
        organizerName: 'Org',
        buildingId: 'BLQ-A',
        specificLocation: 'A-101',
        startTime: cutoff,
        endTime: new Date(cutoff.getTime() + 3_600_000),
        status: 'PENDIENTE_APROBACION',
        createdAt,
      },
    ]);
    prismaEventCount.mockResolvedValueOnce(3);
    const repo = new PrismaModerationRepository(prisma);

    const altaItems = await repo.findPendingProposals(
      { page: 2, limit: 1, urgency: 'ALTA', category: 'ACADEMICO' },
      refNow,
    );
    const altaCount = await repo.countPendingProposals(
      { page: 2, limit: 1, urgency: 'ALTA', category: 'ACADEMICO' },
      refNow,
    );

    expect(prismaEventFindMany).toHaveBeenCalledWith({
      where: {
        status: 'PENDIENTE_APROBACION',
        category: 'ACADEMICO',
        startTime: { lte: cutoff },
      },
      orderBy: { startTime: 'asc' },
      skip: 1,
      take: 1,
    });
    expect(prismaEventCount).toHaveBeenCalledWith({
      where: {
        status: 'PENDIENTE_APROBACION',
        category: 'ACADEMICO',
        startTime: { lte: cutoff },
      },
    });
    expect(altaItems).toHaveLength(1);
    expect(altaItems[0].urgency).toBe('ALTA');
    expect(altaCount).toBe(3);

    prismaEventFindMany.mockResolvedValueOnce([
      {
        id: 'prop-normal-edge',
        title: 'Borde Normal 48h+1ms',
        description: 'Un milisegundo después',
        category: 'ACADEMICO',
        organizerId: 'org-2',
        organizerName: 'Org 2',
        buildingId: 'BLQ-A',
        specificLocation: 'A-102',
        startTime: new Date(cutoff.getTime() + 1),
        endTime: new Date(cutoff.getTime() + 3_600_000),
        status: 'PENDIENTE_APROBACION',
        createdAt,
      },
    ]);
    prismaEventCount.mockResolvedValueOnce(1);

    const normalItems = await repo.findPendingProposals({ page: 1, limit: 10, urgency: 'NORMAL' }, refNow);
    const normalCount = await repo.countPendingProposals({ page: 1, limit: 10, urgency: 'NORMAL' }, refNow);

    expect(prismaEventFindMany).toHaveBeenLastCalledWith({
      where: {
        status: 'PENDIENTE_APROBACION',
        startTime: { gt: cutoff },
      },
      orderBy: { startTime: 'asc' },
      skip: 0,
      take: 10,
    });
    expect(normalItems).toHaveLength(1);
    expect(normalItems[0].urgency).toBe('NORMAL');
    expect(normalCount).toBe(1);
  });

  it('T2.2.5: findReports y findReportById excluyen reporterUserId de la consulta select y del DTO devuelto', async () => {
    const { prisma, prismaReportFindMany, prismaReportFindUnique } = createPrismaTransactionMock();
    const createdAt = new Date('2026-12-09T10:00:00.000Z');
    prismaReportFindMany.mockResolvedValueOnce([
      {
        id: 'rep-1',
        eventId: 'evt-1',
        reason: 'SPAM',
        description: 'Contenido repetido',
        status: 'RECIBIDO',
        reviewedBy: null,
        reviewedAt: null,
        resolutionNotes: null,
        createdAt,
        event: { title: 'Evento X' },
      },
    ]);
    prismaReportFindUnique.mockResolvedValueOnce({
      id: 'rep-1',
      eventId: 'evt-1',
      reason: 'SPAM',
      description: 'Contenido repetido',
      status: 'RECIBIDO',
      reviewedBy: null,
      reviewedAt: null,
      resolutionNotes: null,
      createdAt,
      event: { title: 'Evento X' },
    });

    const repo = new PrismaModerationRepository(prisma);
    const list = await repo.findReports({});
    const detail = await repo.findReportById('rep-1');

    expect(prismaReportFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.not.objectContaining({ reporterUserId: expect.anything() }),
      }),
    );
    expect(prismaReportFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.not.objectContaining({ reporterUserId: expect.anything() }),
      }),
    );
    expect(list).toHaveLength(1);
    expect('reporterUserId' in list[0]).toBe(false);
    expect(detail).not.toBeNull();
    expect('reporterUserId' in detail!).toBe(false);
  });

  it('findProposalById calcula urgency con la referencia temporal recibida igual que findPendingProposals', async () => {
    const refNow = new Date('2029-05-01T10:00:00.000Z');
    const cutoff = new Date(refNow.getTime() + 48 * 60 * 60 * 1000);
    const createdAt = new Date('2029-04-30T10:00:00.000Z');
    const { prisma, prismaEventFindUnique, prismaEventFindMany } = createPrismaTransactionMock();
    const repo = new PrismaModerationRepository(prisma);

    const rowEdgeAlta = {
      id: 'prop-detail-alta',
      title: 'Detalle Borde 48h',
      description: 'Desc',
      category: 'ACADEMICO',
      organizerId: 'org-1',
      organizerName: 'Org 1',
      buildingId: 'BLQ-A',
      specificLocation: 'A-101',
      startTime: cutoff,
      endTime: new Date(cutoff.getTime() + 3_600_000),
      status: 'PENDIENTE_APROBACION',
      createdAt,
    };
    const rowEdgeNormal = {
      ...rowEdgeAlta,
      id: 'prop-detail-normal',
      startTime: new Date(cutoff.getTime() + 1),
      endTime: new Date(cutoff.getTime() + 3_600_001),
    };

    prismaEventFindMany.mockResolvedValueOnce([rowEdgeAlta, rowEdgeNormal]);
    prismaEventFindUnique.mockResolvedValueOnce(rowEdgeAlta).mockResolvedValueOnce(rowEdgeNormal);

    const list = await repo.findPendingProposals({ page: 1, limit: 10 }, refNow);
    const detailAlta = await repo.findProposalById('prop-detail-alta', refNow);
    const detailNormal = await repo.findProposalById('prop-detail-normal', refNow);

    expect(list.map((p) => p.urgency)).toEqual(['ALTA', 'NORMAL']);
    expect(detailAlta?.urgency).toBe('ALTA');
    expect(detailNormal?.urgency).toBe('NORMAL');
  });
});

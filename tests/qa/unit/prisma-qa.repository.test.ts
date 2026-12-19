import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { createQaModule } from '../../../src/modules/qa/module';
import type { IQaRepository } from '../../../src/modules/qa/repositories/qa.repository';
import { PrismaQaRepository } from '../../../src/modules/qa/repositories/prisma/prisma-qa.repository';
import { createPrismaUnitOfWork, InvalidTransactionContextError } from '../../../src/shared/persistence/prisma-transaction';

describe('PrismaQaRepository & QA Module DI (PR-2.4)', () => {
  it('executes question queries and mutations with expected select/orderBy clauses', async () => {
    const now = new Date('2026-12-10T16:00:00.000Z');
    const createdRecord = {
      id: 'q-1',
      eventId: 'evt-1',
      userId: 'u-1',
      authorName: 'Carlos',
      question: '¿Hay certificado?',
      answer: null,
      answeredBy: null,
      answeredAt: null,
      isPublic: true,
      createdAt: now,
    };
    const answeredRecord = {
      ...createdRecord,
      answer: 'Sí, digital.',
      answeredBy: 'org-1',
      answeredAt: now,
    };

    const eventFindUnique = vi.fn().mockResolvedValue({
      id: 'evt-1',
      title: 'Feria Académica',
      status: 'PUBLICADO',
      organizerId: 'org-1',
      organizer: { email: 'org@escuelaing.edu.co' },
    });
    const questionFindMany = vi.fn().mockResolvedValue([createdRecord]);
    const questionCreate = vi.fn().mockResolvedValue(createdRecord);
    const questionFindUnique = vi.fn().mockResolvedValue({
      id: 'q-1',
      eventId: 'evt-1',
      userId: 'u-1',
      isPublic: true,
      author: { email: 'carlos@mail.escuelaing.edu.co' },
      event: { title: 'Feria Académica', organizerId: 'org-1', status: 'PUBLICADO' },
    });
    const questionUpdate = vi.fn().mockResolvedValue(answeredRecord);

    const prismaStub = {
      event: { findUnique: eventFindUnique },
      eventQuestion: {
        findMany: questionFindMany,
        create: questionCreate,
        findUnique: questionFindUnique,
        update: questionUpdate,
      },
    } as unknown as PrismaClient;

    const repository = new PrismaQaRepository(prismaStub);

    await expect(repository.findEventSummaryById('evt-1')).resolves.toEqual({
      id: 'evt-1',
      title: 'Feria Académica',
      status: 'PUBLICADO',
      organizerId: 'org-1',
      organizerEmail: 'org@escuelaing.edu.co',
    });
    expect(eventFindUnique).toHaveBeenCalledWith({
      where: { id: 'evt-1' },
      select: {
        id: true,
        title: true,
        status: true,
        organizerId: true,
        organizer: { select: { email: true } },
      },
    });

    await expect(repository.findPublicQuestionsByEvent('evt-1')).resolves.toEqual([createdRecord]);
    expect(questionFindMany).toHaveBeenCalledWith({
      where: { eventId: 'evt-1', isPublic: true },
      orderBy: { createdAt: 'desc' },
    });

    await expect(
      repository.createQuestion({
        eventId: 'evt-1',
        userId: 'u-1',
        authorName: 'Carlos',
        question: '¿Hay certificado?',
        isPublic: true,
      }),
    ).resolves.toEqual(createdRecord);

    await expect(repository.findQuestionWithEventById('q-1')).resolves.toEqual({
      id: 'q-1',
      eventId: 'evt-1',
      userId: 'u-1',
      authorEmail: 'carlos@mail.escuelaing.edu.co',
      isPublic: true,
      event: { title: 'Feria Académica', organizerId: 'org-1', status: 'PUBLICADO' },
    });

    await expect(
      repository.answerQuestion({
        questionId: 'q-1',
        answer: 'Sí, digital.',
        answeredBy: 'org-1',
        answeredAt: now,
      }),
    ).resolves.toEqual(answeredRecord);
    expect(questionUpdate).toHaveBeenCalledWith({
      where: { id: 'q-1' },
      data: {
        answer: 'Sí, digital.',
        answeredBy: 'org-1',
        answeredAt: now,
      },
    });
  });

  it('propagates PrismaClient errors across all QA persistence operations and handles empty or null results', async () => {
    const prismaStub = {
      event: {
        findUnique: vi
          .fn()
          .mockRejectedValueOnce(new Error('QA event query error'))
          .mockResolvedValueOnce(null),
      },
      eventQuestion: {
        findMany: vi
          .fn()
          .mockRejectedValueOnce(new Error('QA list error'))
          .mockResolvedValueOnce([]),
        create: vi.fn().mockRejectedValue(new Error('QA create error')),
        findUnique: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error('QA findQuestion error')),
        update: vi.fn().mockRejectedValue(new Error('QA update error')),
      },
    } as unknown as PrismaClient;

    const repository = new PrismaQaRepository(prismaStub);
    await expect(repository.findEventSummaryById('evt-1')).rejects.toThrow('QA event query error');
    await expect(repository.findEventSummaryById('evt-missing')).resolves.toBeNull();

    await expect(repository.findPublicQuestionsByEvent('evt-1')).rejects.toThrow('QA list error');
    await expect(repository.findPublicQuestionsByEvent('evt-empty')).resolves.toEqual([]);

    await expect(
      repository.createQuestion({
        eventId: 'evt-1',
        userId: 'u-1',
        authorName: 'Carlos',
        question: '¿Pregunta?',
        isPublic: true,
      }),
    ).rejects.toThrow('QA create error');

    await expect(repository.findQuestionWithEventById('q-missing')).resolves.toBeNull();
    await expect(repository.findQuestionWithEventById('q-err')).rejects.toThrow(
      'QA findQuestion error',
    );

    await expect(
      repository.answerQuestion({
        questionId: 'q-1',
        answer: 'Respuesta',
        answeredBy: 'org-1',
        answeredAt: new Date('2026-12-10T16:00:00.000Z'),
      }),
    ).rejects.toThrow('QA update error');
  });

  it('validates dependencies in createQaModule (explicit DI and fail-fast without prisma/repository)', () => {
    const mockRepo: IQaRepository = {
      findEventSummaryById: vi.fn().mockResolvedValue(null),
      findPublicQuestionsByEvent: vi.fn().mockResolvedValue([]),
      findAllQuestionsByEvent: vi.fn().mockResolvedValue([]),
      createQuestion: vi.fn(),
      lockQuestionForUpdate: vi.fn(),
      findQuestionWithEventById: vi.fn().mockResolvedValue(null),
      answerQuestion: vi.fn(),
      editAnswer: vi.fn(),
      setQuestionVisibility: vi.fn(),
      logVisibilityAudit: vi.fn(),
    };

    const appModule = createQaModule({ qaRepository: mockRepo });
    expect(appModule.prefix).toBe('/api/v1/qa');

    expect(() => createQaModule({})).toThrow('QA module requires either qaRepository or prisma.');
  });

  it('implements editAnswer, setQuestionVisibility, findAllQuestionsByEvent, lockQuestionForUpdate, and logVisibilityAudit (PR-3.8)', async () => {
    const now = new Date('2026-12-17T12:00:00.000Z');
    const findMany = vi.fn().mockResolvedValue([]);
    const update = vi.fn().mockResolvedValue({
      id: 'q-1',
      eventId: 'evt-1',
      userId: 'u-1',
      authorName: 'Carlos',
      question: '¿Pregunta?',
      answer: 'Editada',
      answeredBy: 'org-1',
      answeredAt: now,
      isEdited: true,
      answerUpdatedAt: now,
      isPublic: false,
      moderationReason: 'Motivo válido',
      moderatedBy: 'mod-1',
      moderatedAt: now,
      createdAt: now,
    });
    const auditCreate = vi.fn().mockResolvedValue({});
    const queryRaw = vi.fn().mockResolvedValue([{ id: 'q-1' }]);

    const prismaStub = {
      eventQuestion: { findMany, update },
      auditLog: { create: auditCreate },
      $queryRaw: queryRaw,
    } as unknown as PrismaClient;

    const repo = new PrismaQaRepository(prismaStub);
    await repo.findAllQuestionsByEvent('evt-1');
    expect(findMany).toHaveBeenCalledWith({
      where: { eventId: 'evt-1' },
      orderBy: { createdAt: 'desc' },
    });

    const txStub = {
      eventQuestion: { findMany, update },
      auditLog: { create: auditCreate },
      $queryRaw: queryRaw,
    } as unknown as PrismaClient;

    const uow = createPrismaUnitOfWork({
      $transaction: async (fn) => fn(txStub),
    });

    await expect(
      repo.editAnswer(
        {
          questionId: 'q-1',
          answer: 'Editada',
          answeredBy: 'org-1',
          answerUpdatedAt: now,
        },
        {} as never,
      ),
    ).rejects.toThrow(InvalidTransactionContextError);

    await uow.execute(async (tx) => {
      await repo.editAnswer(
        {
          questionId: 'q-1',
          answer: 'Editada',
          answeredBy: 'org-1',
          answerUpdatedAt: now,
        },
        tx,
      );
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'q-1' },
      data: {
        answer: 'Editada',
        answeredBy: 'org-1',
        isEdited: true,
        answerUpdatedAt: now,
      },
    });

    await expect(repo.lockQuestionForUpdate('q-1', {} as never)).rejects.toThrow(
      InvalidTransactionContextError,
    );

    await expect(
      repo.setQuestionVisibility(
        {
          questionId: 'q-1',
          isPublic: false,
          moderationReason: 'Motivo válido',
          moderatedBy: 'mod-1',
          moderatedAt: now,
        },
        {} as never,
      ),
    ).rejects.toThrow(InvalidTransactionContextError);

    await uow.execute(async (tx) => {
      await repo.lockQuestionForUpdate('q-1', tx);
      await repo.setQuestionVisibility(
        {
          questionId: 'q-1',
          isPublic: false,
          moderationReason: 'Motivo válido',
          moderatedBy: 'mod-1',
          moderatedAt: now,
        },
        tx,
      );
      await repo.logVisibilityAudit(
        {
          actorId: 'mod-1',
          questionId: 'q-1',
          eventId: 'evt-1',
          isHidden: true,
          previousHidden: false,
          reason: 'Motivo válido',
          ipAddress: '10.0.0.1',
        },
        tx,
      );
    });

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'q-1' },
      data: {
        isPublic: false,
        moderationReason: 'Motivo válido',
        moderatedBy: 'mod-1',
        moderatedAt: now,
      },
    });
    expect(auditCreate).toHaveBeenCalledWith({
      data: {
        actorId: 'mod-1',
        action: 'QA_QUESTION_VISIBILITY_CHANGED',
        targetEntity: 'EventQuestion',
        targetId: 'q-1',
        payload: {
          eventId: 'evt-1',
          isHidden: true,
          previousHidden: false,
          reason: 'Motivo válido',
        },
        ipAddress: '10.0.0.1',
        requestId: null,
        traceparent: null,
      },
    });
  });
});

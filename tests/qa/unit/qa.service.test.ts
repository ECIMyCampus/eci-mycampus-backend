import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QaServiceImpl, type IQaRepository } from '../../../src/modules/qa';
import type { ITransactionalOutboxWriter, TransactionalNotificationDraft } from '../../../src/shared/application/outbox';
import type { TextModerationPort } from '../../../src/shared/application/text-moderation';
import type { TransactionContext } from '../../../src/shared/application/unit-of-work';
import { createPrismaUnitOfWork } from '../../../src/shared/persistence/prisma-transaction';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';

describe('QA Service (MC-QA-RF-01, MC-QA-RF-02A, CI-05, D-51)', () => {
  let service: QaServiceImpl;
  let mockRepository: IQaRepository;
  let state: {
    eventStatus: string;
    isPublic: boolean;
  };

  const EVENT_ID = '11111111-1111-4111-8111-111111111111';
  const QUESTION_ID = 'qqqqqqqq-1111-4111-8111-111111111111';
  const ORGANIZER_ID = 'u-organizer';

  beforeEach(() => {
    state = {
      eventStatus: 'PUBLICADO',
      isPublic: true,
    };

    mockRepository = {
      findEventSummaryById: async (eventId) =>
        eventId === EVENT_ID
          ? { id: EVENT_ID, status: state.eventStatus, organizerId: ORGANIZER_ID }
          : null,
      findPublicQuestionsByEvent: async () => [
        {
          id: QUESTION_ID,
          eventId: EVENT_ID,
          userId: 'student-1',
          authorName: 'Carlos',
          question: '¿Hay parqueadero disponible?',
          answer: 'Sí, en el bloque L',
          answeredBy: ORGANIZER_ID,
          answeredAt: new Date(),
          isPublic: true,
          createdAt: new Date(),
        },
      ],
      findAllQuestionsByEvent: async () => [],
      createQuestion: async (data) => ({
        id: 'new-q-id',
        ...data,
        answer: null,
        answeredBy: null,
        answeredAt: null,
        createdAt: new Date(),
      }),
      lockQuestionForUpdate: vi.fn(),
      findQuestionWithEventById: async (questionId) =>
        questionId === QUESTION_ID
          ? {
              id: QUESTION_ID,
              eventId: EVENT_ID,
              isPublic: state.isPublic,
              event: { organizerId: ORGANIZER_ID, status: state.eventStatus },
            }
          : null,
      answerQuestion: async (data) => ({
        id: QUESTION_ID,
        eventId: EVENT_ID,
        userId: 'student-1',
        authorName: 'Carlos',
        question: '¿Hay parqueadero disponible?',
        answer: data.answer,
        answeredBy: data.answeredBy,
        answeredAt: data.answeredAt,
        isPublic: state.isPublic,
        createdAt: new Date(),
      }),
      editAnswer: vi.fn(),
      setQuestionVisibility: vi.fn(),
      logVisibilityAudit: vi.fn(),
    };

    const baseUow = createPrismaUnitOfWork({ $transaction: async (fn) => fn({}) });
    service = new QaServiceImpl(mockRepository, undefined, baseUow);
  });

  describe('getQuestionsByEvent', () => {
    it('returns public event questions', async () => {
      const list = await service.getQuestionsByEvent(EVENT_ID);
      expect(list).toHaveLength(1);
      expect(list[0].question).toContain('parqueadero');
      expect(list[0].answer).toContain('bloque L');
    });

    it('hides BORRADOR even from APROBADOR and ADMINISTRADOR (404), allowing other unpublished states for organizer, APROBADOR, or ADMINISTRADOR', async () => {
      state.eventStatus = 'BORRADOR';

      await expect(
        service.getQuestionsByEvent(EVENT_ID, { id: 'otro', permissions: ['PUBLICADOR'] }),
      ).rejects.toThrow(ResourceNotFoundException);
      await expect(
        service.getQuestionsByEvent(EVENT_ID, { id: 'approver-1', permissions: ['APROBADOR'] }),
      ).rejects.toThrow(ResourceNotFoundException);
      await expect(
        service.getQuestionsByEvent(EVENT_ID, { id: 'admin-1', permissions: ['ADMINISTRADOR'] }),
      ).rejects.toThrow(ResourceNotFoundException);
      await expect(
        service.getQuestionsByEvent(EVENT_ID, { id: ORGANIZER_ID, permissions: [] }),
      ).resolves.toHaveLength(1);

      state.eventStatus = 'PENDIENTE_APROBACION';

      await expect(
        service.getQuestionsByEvent(EVENT_ID, { id: 'otro', permissions: ['PUBLICADOR'] }),
      ).rejects.toThrow(ResourceNotFoundException);
      await expect(
        service.getQuestionsByEvent(EVENT_ID, { id: ORGANIZER_ID, permissions: [] }),
      ).resolves.toHaveLength(1);
      await expect(
        service.getQuestionsByEvent(EVENT_ID, { id: 'approver-1', permissions: ['APROBADOR'] }),
      ).resolves.toHaveLength(1);
      await expect(
        service.getQuestionsByEvent(EVENT_ID, { id: 'admin-1', permissions: ['ADMINISTRADOR'] }),
      ).resolves.toHaveLength(1);
    });
  });

  describe('askQuestion', () => {
    it('publishes a question linked to the event', async () => {
      const q = await service.askQuestion(EVENT_ID, 'u-student-2', 'María', '¿Se entrega certificado?');
      expect(q.question).toBe('¿Se entrega certificado?');
      expect(q.authorName).toBe('María');
      expect(q.answer).toBeNull();
    });

    it('throws ResourceNotFoundException when the event does not exist', async () => {
      await expect(
        service.askQuestion('evento-inexistente', 'u-student-2', 'María', '¿Pregunta?'),
      ).rejects.toThrow(ResourceNotFoundException);
    });
  });

  describe('answerQuestion (exclusive ownership)', () => {
    it('allows only the event organizer to answer', async () => {
      const answered = await service.answerQuestion(
        QUESTION_ID,
        'Sí, se enviará por correo.',
        ORGANIZER_ID,
      );
      expect(answered.answer).toBe('Sí, se enviará por correo.');
      expect(answered.answeredBy).toBe(ORGANIZER_ID);
    });

    it('blocks non-organizer users, including admins or approvers, with ForbiddenException (403)', async () => {
      await expect(
        service.answerQuestion(QUESTION_ID, 'Respuesta administrativa.', 'admin-user'),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        service.answerQuestion(QUESTION_ID, 'Respuesta de aprobador.', 'approver-user'),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        service.answerQuestion(QUESTION_ID, 'Intento', 'otro-estudiante'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws ResourceNotFoundException (404) when the question does not exist or is not public', async () => {
      await expect(
        service.answerQuestion('inexistente', 'Respuesta', ORGANIZER_ID),
      ).rejects.toThrow(ResourceNotFoundException);

      state.isPublic = false;
      await expect(
        service.answerQuestion(QUESTION_ID, 'Respuesta', ORGANIZER_ID),
      ).rejects.toThrow(ResourceNotFoundException);
    });

    it('throws ConflictException (409) when the event is CANCELADO or ARCHIVADO', async () => {
      state.eventStatus = 'CANCELADO';
      await expect(
        service.answerQuestion(QUESTION_ID, 'Respuesta tardía', ORGANIZER_ID),
      ).rejects.toThrow(ConflictException);

      state.eventStatus = 'ARCHIVADO';
      await expect(
        service.answerQuestion(QUESTION_ID, 'Respuesta tardía', ORGANIZER_ID),
      ).rejects.toThrow(ConflictException);
    });

    it('propagates repository errors on queries and mutations', async () => {
      const failingRepo: IQaRepository = {
        ...mockRepository,
        findPublicQuestionsByEvent: async () => {
          throw new Error('QA read failed');
        },
        answerQuestion: async () => {
          throw new Error('QA write failed');
        },
      };
      const failingUow = createPrismaUnitOfWork({ $transaction: async (fn) => fn({}) });
      const failingService = new QaServiceImpl(failingRepo, undefined, failingUow);

      await expect(failingService.getQuestionsByEvent(EVENT_ID)).rejects.toThrow('QA read failed');
      await expect(
        failingService.answerQuestion(QUESTION_ID, 'Respuesta', ORGANIZER_ID),
      ).rejects.toThrow('QA write failed');
    });
  });

  describe('PR-3.3 Atomic Unit of Work & Outbox (QA_NEW_QUESTION / QA_QUESTION_ANSWERED)', () => {
    it('enqueues notifications with deterministic keys inside IUnitOfWork and rolls back if outbox fails', async () => {
      const persistedQuestions: string[] = [];
      const persistedAnswers: string[] = [];
      const enqueuedDrafts: TransactionalNotificationDraft[] = [];

      const uow = createPrismaUnitOfWork({
        $transaction: async (fn) => {
          const snapQuestions = [...persistedQuestions];
          const snapAnswers = [...persistedAnswers];
          try {
            return await fn({});
          } catch (error) {
            persistedQuestions.length = 0;
            persistedQuestions.push(...snapQuestions);
            persistedAnswers.length = 0;
            persistedAnswers.push(...snapAnswers);
            throw error;
          }
        },
      });

      const atomicRepo: IQaRepository = {
        ...mockRepository,
        findEventSummaryById: async () => ({
          id: EVENT_ID,
          title: 'Feria Académica',
          status: 'PUBLICADO',
          organizerId: ORGANIZER_ID,
          organizerEmail: 'org@escuelaing.edu.co',
        }),
        createQuestion: async (data) => {
          persistedQuestions.push(data.question);
          return {
            id: 'q-atomic-1',
            ...data,
            answer: null,
            answeredBy: null,
            answeredAt: null,
            createdAt: new Date('2026-12-10T10:00:00.000Z'),
          };
        },
        findQuestionWithEventById: async () => ({
          id: QUESTION_ID,
          eventId: EVENT_ID,
          userId: 'student-1',
          authorEmail: 'carlos@mail.escuelaing.edu.co',
          isPublic: true,
          event: { title: 'Feria Académica', organizerId: ORGANIZER_ID, status: 'PUBLICADO' },
        }),
        answerQuestion: async (data) => {
          persistedAnswers.push(data.answer);
          return {
            id: QUESTION_ID,
            eventId: EVENT_ID,
            userId: 'student-1',
            authorName: 'Carlos',
            question: '¿Hay parqueadero?',
            answer: data.answer,
            answeredBy: data.answeredBy,
            answeredAt: data.answeredAt,
            isPublic: true,
            createdAt: new Date('2026-12-10T10:00:00.000Z'),
          };
        },
      };

      const writer: ITransactionalOutboxWriter = {
        enqueue: vi.fn(async (_tx, draft) => {
          enqueuedDrafts.push(draft);
        }),
        enqueueBatch: vi.fn(),
        cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
      };
      const atomicService = new QaServiceImpl(atomicRepo, () => new Date(), uow, writer);

      await atomicService.askQuestion(EVENT_ID, 'student-1', 'Carlos', '¿Se transmite?');
      await atomicService.answerQuestion(QUESTION_ID, 'Sí, por Teams institucional.', ORGANIZER_ID);

      expect(enqueuedDrafts).toHaveLength(2);
      expect(enqueuedDrafts[0]).toMatchObject({
        eventType: 'QA_NEW_QUESTION',
        recipientId: ORGANIZER_ID,
        idempotencyKey: 'mc:v1:QA_NEW_QUESTION:q-atomic-1:u-organizer:created',
      });
      expect(enqueuedDrafts[1]!.eventType).toBe('QA_QUESTION_ANSWERED');
      expect(enqueuedDrafts[1]!.recipientId).toBe('student-1');

      const failingWriter: ITransactionalOutboxWriter = {
        enqueue: vi.fn().mockRejectedValue(new Error('outbox qa fail')),
        enqueueBatch: vi.fn(),
        cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
      };
      const failingAtomic = new QaServiceImpl(atomicRepo, () => new Date(), uow, failingWriter);

      await expect(
        failingAtomic.askQuestion(EVENT_ID, 'student-1', 'Carlos', '¿Rollback?'),
      ).rejects.toThrow('outbox qa fail');
      expect(persistedQuestions).toEqual(['¿Se transmite?']);

      await expect(
        failingAtomic.answerQuestion(QUESTION_ID, 'Respuesta abortada', ORGANIZER_ID),
      ).rejects.toThrow('outbox qa fail');
      expect(persistedAnswers).toEqual(['Sí, por Teams institucional.']);
    });
  });

  describe('PR-3.8 External Moderation, Answer Editing (D-51), and Soft-Hide', () => {
    it('evaluates questions and answers with TextModerationPort outside transactions and rejects prohibited language (400)', async () => {
      const txEvents: string[] = [];
      const modEvents: string[] = [];
      let allowModeration = false;
      const createSpy = vi.fn(async (data) => ({
        id: 'q-mod-1',
        ...data,
        answer: null,
        answeredBy: null,
        answeredAt: null,
        createdAt: new Date(),
      }));

      const uow = createPrismaUnitOfWork({
        $transaction: async (fn) => {
          txEvents.push('tx-start');
          const res = await fn({});
          txEvents.push('tx-end');
          return res;
        },
      });
      const outbox: ITransactionalOutboxWriter = {
        enqueue: vi.fn(),
        enqueueBatch: vi.fn(),
        cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
      };
      const moderationPort: TextModerationPort = {
        moderate: vi.fn<TextModerationPort['moderate']>(async () => {
          modEvents.push(`mod-in-tx=${txEvents.includes('tx-start') && !txEvents.includes('tx-end')}`);
          return allowModeration
            ? { allowed: true, source: 'external', degraded: false }
            : { allowed: false, source: 'external', degraded: false, reason: 'Lenguaje inapropiado' };
        }),
      };

      const moderatedService = new QaServiceImpl(
        {
          ...mockRepository,
          createQuestion: createSpy,
          findQuestionWithEventById: async () => ({
            id: QUESTION_ID,
            eventId: EVENT_ID,
            userId: 'student-1',
            authorEmail: 'student1@mail.escuelaing.edu.co',
            answer: null,
            isPublic: true,
            event: { title: 'Feria', organizerId: ORGANIZER_ID, status: 'PUBLICADO' },
          }),
        },
        () => new Date('2026-12-17T10:00:00.000Z'),
        uow,
        outbox,
        moderationPort,
      );

      // Question rejected by moderator: 400 without saving or enqueueing outbox
      await expect(
        moderatedService.askQuestion(EVENT_ID, 'student-1', 'Carlos', '¿Organizador malparido?'),
      ).rejects.toThrow(BadRequestException);
      expect(createSpy).not.toHaveBeenCalled();
      expect(outbox.enqueue).not.toHaveBeenCalled();
      expect(txEvents).toEqual([]);

      // Answer rejected by moderator: 400 without persisting or notifying
      await expect(
        moderatedService.answerQuestion(QUESTION_ID, 'Respuesta ofensiva', ORGANIZER_ID),
      ).rejects.toThrow(BadRequestException);
      expect(outbox.enqueue).not.toHaveBeenCalled();

      // Allowed question: moderation always happens BEFORE opening transaction
      allowModeration = true;
      const saved = await moderatedService.askQuestion(EVENT_ID, 'student-1', 'Carlos', '¿Habrá refrigerio?');
      expect(saved.question).toBe('¿Habrá refrigerio?');
      expect(modEvents.every((e) => e === 'mod-in-tx=false')).toBe(true);
      expect(createSpy).toHaveBeenCalledTimes(1);
    });

    it('allows only organizer to edit answer, marks isEdited, and notifies only the author (D-51)', async () => {
      const enqueued: TransactionalNotificationDraft[] = [];
      let currentAnswer: string | null = 'Respuesta inicial.';
      const answeredAt = new Date('2026-12-17T08:00:00.000Z');
      const editedAt = new Date('2026-12-17T11:30:00.000Z');
      let isEdited = false;
      let answerUpdatedAt: Date | null = null;

      const uow = createPrismaUnitOfWork({
        $transaction: async (fn) => fn({}),
      });
      const outbox: ITransactionalOutboxWriter = {
        enqueue: vi.fn(async (_tx, draft) => {
          enqueued.push(draft);
        }),
        enqueueBatch: vi.fn(),
        cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
      };
      const repo: IQaRepository = {
        ...mockRepository,
        findQuestionWithEventById: async () => ({
          id: QUESTION_ID,
          eventId: EVENT_ID,
          userId: 'student-author',
          authorEmail: 'author@mail.escuelaing.edu.co',
          answer: currentAnswer,
          answeredAt,
          isEdited,
          answerUpdatedAt,
          isPublic: state.isPublic,
          event: { title: 'Simposio ECI', organizerId: ORGANIZER_ID, status: state.eventStatus },
        }),
        editAnswer: async (data) => {
          currentAnswer = data.answer;
          isEdited = true;
          answerUpdatedAt = data.answerUpdatedAt;
          return {
            id: QUESTION_ID,
            eventId: EVENT_ID,
            userId: 'student-author',
            authorName: 'Carlos',
            question: '¿Se entrega certificado?',
            answer: currentAnswer,
            answeredBy: data.answeredBy,
            answeredAt,
            isEdited: true,
            answerUpdatedAt: data.answerUpdatedAt,
            isPublic: state.isPublic,
            createdAt: new Date('2026-12-17T07:00:00.000Z'),
          };
        },
      };

      const editService = new QaServiceImpl(repo, () => editedAt, uow, outbox);

      // Negative authorizations (APROBADOR, ADMIN, other user -> 403)
      await expect(
        editService.editAnswer(QUESTION_ID, 'Edición ajena', 'approver-1'),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        editService.editAnswer(QUESTION_ID, 'Edición admin', 'admin-1'),
      ).rejects.toThrow(ForbiddenException);
      expect(enqueued).toHaveLength(0);

      // Valid edit by organizer
      const edited = await editService.editAnswer(
        QUESTION_ID,
        'Actualización: el aula será B-204.',
        ORGANIZER_ID,
      );
      expect(edited).toMatchObject({
        id: QUESTION_ID,
        answer: 'Actualización: el aula será B-204.',
        isEdited: true,
        answeredAt: answeredAt.toISOString(),
        answerUpdatedAt: editedAt.toISOString(),
      });
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]).toMatchObject({
        eventType: 'QA_ANSWER_EDITED',
        recipientId: 'student-author',
      });

      // POST on already answered question -> 409; PATCH on unanswered question -> 409
      await expect(
        editService.answerQuestion(QUESTION_ID, 'Duplicada', ORGANIZER_ID),
      ).rejects.toThrow(ConflictException);
      currentAnswer = null;
      await expect(
        editService.editAnswer(QUESTION_ID, 'Sin base previa', ORGANIZER_ID),
      ).rejects.toThrow(ConflictException);
    });

    it('allows soft-hide/restore by organizer or APROBADOR with mandatory audit, same tx, rollback, and rejection without UoW', async () => {
      let rowIsPublic = true;
      let moderationReason: string | null = null;
      let moderatedAt: Date | null = null;
      let moderatedBy: string | null = null;
      const audits: unknown[] = [];
      let failAudit = false;
      let txPassedToLock: TransactionContext | undefined;
      let txPassedToFind: TransactionContext | undefined;
      let txPassedToSet: TransactionContext | undefined;
      let txPassedToAudit: TransactionContext | undefined;
      const callOrder: string[] = [];

      const uow = createPrismaUnitOfWork({
        $transaction: async (fn) => {
          const snapPublic = rowIsPublic;
          const snapReason = moderationReason;
          const snapAt = moderatedAt;
          const snapBy = moderatedBy;
          const snapAuditsLen = audits.length;
          try {
            return await fn({});
          } catch (error) {
            rowIsPublic = snapPublic;
            moderationReason = snapReason;
            moderatedAt = snapAt;
            moderatedBy = snapBy;
            audits.splice(snapAuditsLen);
            throw error;
          }
        },
      });

      const repo: IQaRepository = {
        ...mockRepository,
        lockQuestionForUpdate: async (_id, tx) => {
          txPassedToLock = tx;
          callOrder.push('lock');
        },
        findPublicQuestionsByEvent: async () =>
          rowIsPublic
            ? [
                {
                  id: QUESTION_ID,
                  eventId: EVENT_ID,
                  userId: 'student-1',
                  authorName: 'Carlos',
                  question: '¿Pregunta?',
                  answer: null,
                  answeredBy: null,
                  answeredAt: null,
                  isPublic: true,
                  createdAt: new Date(),
                },
              ]
            : [],
        findAllQuestionsByEvent: async () => [
          {
            id: QUESTION_ID,
            eventId: EVENT_ID,
            userId: 'student-1',
            authorName: 'Carlos',
            question: '¿Pregunta?',
            answer: null,
            answeredBy: null,
            answeredAt: null,
            isPublic: rowIsPublic,
            moderationReason,
            moderatedBy,
            moderatedAt,
            createdAt: new Date(),
          },
        ],
        findQuestionWithEventById: async (id, tx) => {
          txPassedToFind = tx;
          callOrder.push('find');
          return id === QUESTION_ID
            ? {
                id: QUESTION_ID,
                eventId: EVENT_ID,
                isPublic: rowIsPublic,
                moderationReason,
                moderatedAt,
                event: { organizerId: ORGANIZER_ID, status: 'PUBLICADO' },
              }
            : null;
        },
        setQuestionVisibility: async (params, tx) => {
          txPassedToSet = tx;
          callOrder.push('update');
          rowIsPublic = params.isPublic;
          moderationReason = params.moderationReason;
          moderatedBy = params.moderatedBy;
          moderatedAt = params.moderatedAt;
          return {
            id: QUESTION_ID,
            eventId: EVENT_ID,
            userId: 'student-1',
            authorName: 'Carlos',
            question: '¿Pregunta?',
            answer: null,
            answeredBy: null,
            answeredAt: null,
            isPublic: rowIsPublic,
            moderationReason,
            moderatedBy,
            moderatedAt,
            createdAt: new Date(),
          };
        },
        logVisibilityAudit: async (entry, tx) => {
          txPassedToAudit = tx;
          callOrder.push('audit');
          if (failAudit) throw new Error('Audit write failure');
          audits.push(entry);
        },
      };

      const modAt = new Date('2026-12-17T12:00:00.000Z');
      const visService = new QaServiceImpl(repo, () => modAt, uow);

      // Missing IUnitOfWork: operation rejected without calling repository or altering state
      const serviceWithoutUow = new QaServiceImpl(repo, () => modAt);
      const lockVisSpy = vi.spyOn(repo, 'lockQuestionForUpdate');
      const setVisSpy = vi.spyOn(repo, 'setQuestionVisibility');
      const auditSpy = vi.spyOn(repo, 'logVisibilityAudit');
      await expect(
        serviceWithoutUow.setQuestionVisibility(
          QUESTION_ID,
          { hidden: true, reason: 'Sin unidad de trabajo' },
          { id: 'approver-1', permissions: ['APROBADOR'] },
        ),
      ).rejects.toThrow('requires an active IUnitOfWork transaction');
      expect(lockVisSpy).not.toHaveBeenCalled();
      expect(setVisSpy).not.toHaveBeenCalled();
      expect(auditSpy).not.toHaveBeenCalled();
      expect(rowIsPublic).toBe(true);
      expect(audits).toHaveLength(0);

      // Pure ADMIN without APROBADOR and third parties cannot moderate visibility (403)
      await expect(
        visService.setQuestionVisibility(
          QUESTION_ID,
          { hidden: true, reason: 'Motivo de prueba suficiente' },
          { id: 'admin-only', permissions: ['ADMINISTRADOR'] },
        ),
      ).rejects.toThrow(ForbiddenException);

      // Hiding without reason -> 400
      await expect(
        visService.setQuestionVisibility(
          QUESTION_ID,
          { hidden: true },
          { id: 'approver-1', permissions: ['APROBADOR'] },
        ),
      ).rejects.toThrow(BadRequestException);

      // Audit failure: verified rollback of visibility, reason, actor, timestamp, and audit
      failAudit = true;
      callOrder.length = 0;
      await expect(
        visService.setQuestionVisibility(
          QUESTION_ID,
          { hidden: true, reason: 'Lenguaje inapropiado confirmado' },
          { id: 'approver-1', permissions: ['APROBADOR'] },
          '10.1.0.9',
        ),
      ).rejects.toThrow('Audit write failure');
      expect(callOrder).toEqual(['lock', 'find', 'update', 'audit']);
      expect(rowIsPublic).toBe(true);
      expect(moderationReason).toBeNull();
      expect(moderatedBy).toBeNull();
      expect(moderatedAt).toBeNull();
      expect(audits).toHaveLength(0);
      expect(txPassedToSet).toBeDefined();
      expect(txPassedToFind).toBe(txPassedToSet);
      expect(txPassedToAudit).toBe(txPassedToSet);
      expect(txPassedToLock).toBe(txPassedToSet);

      // Valid hide by APROBADOR using the exact same TransactionContext and lock->find->update->audit order
      failAudit = false;
      callOrder.length = 0;
      const hiddenByApprover = await visService.setQuestionVisibility(
        QUESTION_ID,
        { hidden: true, reason: 'Lenguaje inapropiado confirmado' },
        { id: 'approver-1', permissions: ['APROBADOR'] },
        '10.1.0.9',
      );
      expect(callOrder).toEqual(['lock', 'find', 'update', 'audit']);
      expect(hiddenByApprover).toEqual({
        questionId: QUESTION_ID,
        isHidden: true,
        moderationReason: 'Lenguaje inapropiado confirmado',
        moderatedAt: modAt.toISOString(),
      });
      expect(txPassedToSet).toBeDefined();
      expect(txPassedToFind).toBe(txPassedToSet);
      expect(txPassedToAudit).toBe(txPassedToSet);
      expect(txPassedToLock).toBe(txPassedToSet);
      expect(audits).toHaveLength(1);

      // Excluded from standard community; visible with includeHidden only for organizer or APROBADOR
      await expect(
        visService.getQuestionsByEvent(EVENT_ID, { id: 'student-2', permissions: [] }),
      ).resolves.toHaveLength(0);
      await expect(
        visService.getQuestionsByEvent(
          EVENT_ID,
          { id: 'student-2', permissions: [] },
          { includeHidden: true },
        ),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        visService.getQuestionsByEvent(
          EVENT_ID,
          { id: ORGANIZER_ID, permissions: [] },
          { includeHidden: true },
        ),
      ).resolves.toHaveLength(1);

      // Restore by organizer
      const restored = await visService.setQuestionVisibility(
        QUESTION_ID,
        { hidden: false },
        { id: ORGANIZER_ID, permissions: ['PUBLICADOR'] },
      );
      expect(restored.isHidden).toBe(false);
      expect(restored.moderationReason).toBeNull();
      await expect(visService.getQuestionsByEvent(EVENT_ID)).resolves.toHaveLength(1);

      // Valid hide directly by owning organizer
      const hiddenByOrganizer = await visService.setQuestionVisibility(
        QUESTION_ID,
        { hidden: true, reason: 'Información logística duplicada' },
        { id: ORGANIZER_ID, permissions: [] },
        '10.1.0.10',
      );
      expect(hiddenByOrganizer).toMatchObject({
        questionId: QUESTION_ID,
        isHidden: true,
        moderationReason: 'Información logística duplicada',
      });
      expect(audits).toHaveLength(3);
    });

    it('requires mandatory findAllQuestionsByEvent when includeHidden=true and active UnitOfWork for answering and editing without fallback', async () => {
      const hiddenQuestion = {
        id: QUESTION_ID,
        eventId: EVENT_ID,
        userId: 'student-1',
        authorName: 'Carlos',
        question: 'Pregunta moderada',
        answer: null,
        answeredBy: null,
        answeredAt: null,
        isPublic: false,
        moderationReason: 'Contenido duplicado',
        moderatedAt: new Date('2026-12-17T08:00:00.000Z'),
        createdAt: new Date('2026-12-17T07:00:00.000Z'),
      };

      const findPublicSpy = vi.fn().mockResolvedValue([]);
      const findAllSpy = vi.fn().mockResolvedValue([hiddenQuestion]);
      const lockSpy = vi.fn();
      const answerSpy = vi.fn();
      const editSpy = vi.fn();
      const enqueueSpy = vi.fn();
      const moderateSpy = vi.fn<TextModerationPort['moderate']>(async () => ({
        allowed: true,
        source: 'external',
        degraded: false,
      }));

      const noUowRepo: IQaRepository = {
        ...mockRepository,
        findPublicQuestionsByEvent: findPublicSpy,
        findAllQuestionsByEvent: findAllSpy,
        lockQuestionForUpdate: lockSpy,
        answerQuestion: answerSpy,
        editAnswer: editSpy,
      };

      const noUowService = new QaServiceImpl(
        noUowRepo,
        () => new Date('2026-12-17T09:00:00.000Z'),
        undefined,
        { enqueue: enqueueSpy, enqueueBatch: vi.fn(),
        cancelPendingEventReminders: vi.fn().mockResolvedValue(0), },
        { moderate: moderateSpy },
      );

      // includeHidden=true always queries findAllQuestionsByEvent and never falls back to findPublicQuestionsByEvent
      const hiddenResult = await noUowService.getQuestionsByEvent(
        EVENT_ID,
        { id: 'approver-1', permissions: ['APROBADOR'] },
        { includeHidden: true },
      );
      expect(findAllSpy).toHaveBeenCalledTimes(1);
      expect(findAllSpy).toHaveBeenCalledWith(EVENT_ID);
      expect(findPublicSpy).not.toHaveBeenCalled();
      expect(hiddenResult).toHaveLength(1);
      expect(hiddenResult[0]).toMatchObject({
        id: QUESTION_ID,
        isHidden: true,
        moderationReason: 'Contenido duplicado',
      });

      // Without active IUnitOfWork: rejects both answerQuestion and editAnswer before mutating state or calling external moderation
      await expect(
        noUowService.answerQuestion(QUESTION_ID, 'Respuesta sin UoW', ORGANIZER_ID),
      ).rejects.toThrow('requires an active IUnitOfWork transaction');
      await expect(
        noUowService.editAnswer(QUESTION_ID, 'Edición sin UoW', ORGANIZER_ID),
      ).rejects.toThrow('requires an active IUnitOfWork transaction');
      expect(moderateSpy).not.toHaveBeenCalled();
      expect(lockSpy).not.toHaveBeenCalled();
      expect(answerSpy).not.toHaveBeenCalled();
      expect(editSpy).not.toHaveBeenCalled();
      expect(enqueueSpy).not.toHaveBeenCalled();

      // With active IUnitOfWork: moderation runs outside tx; lock, find, write, and outbox share the same tx
      let currentAnswer: string | null = null;
      const callOrder: string[] = [];
      const txLog: {
        lock?: TransactionContext;
        find?: TransactionContext;
        write?: TransactionContext;
        outbox?: TransactionContext;
      } = {};

      const activeUow = createPrismaUnitOfWork({
        $transaction: async (fn) => {
          callOrder.push('tx:begin');
          const res = await fn({});
          callOrder.push('tx:commit');
          return res;
        },
      });

      const txRepo: IQaRepository = {
        ...mockRepository,
        lockQuestionForUpdate: async (_id, tx) => {
          callOrder.push('lock');
          txLog.lock = tx;
        },
        findQuestionWithEventById: async (_id, tx) => {
          callOrder.push(tx ? 'find:tx' : 'find:pre-tx');
          if (tx) {
            txLog.find = tx;
          }
          return {
            id: QUESTION_ID,
            eventId: EVENT_ID,
            userId: 'student-author',
            authorEmail: 'author@mail.escuelaing.edu.co',
            answer: currentAnswer,
            answeredAt: currentAnswer ? new Date('2026-12-17T08:30:00.000Z') : null,
            isEdited: false,
            answerUpdatedAt: null,
            isPublic: true,
            event: { title: 'Simposio ECI', organizerId: ORGANIZER_ID, status: 'PUBLICADO' },
          };
        },
        answerQuestion: async (data, tx) => {
          callOrder.push('write:answer');
          txLog.write = tx;
          currentAnswer = data.answer;
          return {
            id: QUESTION_ID,
            eventId: EVENT_ID,
            userId: 'student-author',
            authorName: 'Carlos',
            question: 'Pregunta',
            answer: data.answer,
            answeredBy: data.answeredBy,
            answeredAt: data.answeredAt,
            isEdited: false,
            answerUpdatedAt: null,
            isPublic: true,
            createdAt: new Date('2026-12-17T07:00:00.000Z'),
          };
        },
        editAnswer: async (data, tx) => {
          callOrder.push('write:edit');
          txLog.write = tx;
          currentAnswer = data.answer;
          return {
            id: QUESTION_ID,
            eventId: EVENT_ID,
            userId: 'student-author',
            authorName: 'Carlos',
            question: 'Pregunta',
            answer: data.answer,
            answeredBy: data.answeredBy,
            answeredAt: new Date('2026-12-17T08:30:00.000Z'),
            isEdited: true,
            answerUpdatedAt: data.answerUpdatedAt,
            isPublic: true,
            createdAt: new Date('2026-12-17T07:00:00.000Z'),
          };
        },
      };

      const activeService = new QaServiceImpl(
        txRepo,
        () => new Date('2026-12-17T09:00:00.000Z'),
        activeUow,
        {
          enqueue: async (tx: TransactionContext, draft: TransactionalNotificationDraft) => {
            callOrder.push('outbox');
            txLog.outbox = tx;
            enqueueSpy(draft);
          },
          enqueueBatch: vi.fn(),
        cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
        },
        {
          moderate: async () => {
            callOrder.push('moderate');
            return { allowed: true, source: 'external', degraded: false };
          },
        },
      );

      await activeService.answerQuestion(QUESTION_ID, 'Primera respuesta válida.', ORGANIZER_ID);
      expect(callOrder).toEqual([
        'find:pre-tx',
        'moderate',
        'tx:begin',
        'lock',
        'find:tx',
        'write:answer',
        'outbox',
        'tx:commit',
      ]);
      expect(txLog.lock).toBeDefined();
      expect(txLog.find).toBe(txLog.lock);
      expect(txLog.write).toBe(txLog.lock);
      expect(txLog.outbox).toBe(txLog.lock);

      callOrder.length = 0;
      txLog.lock = undefined;
      txLog.find = undefined;
      txLog.write = undefined;
      txLog.outbox = undefined;

      await activeService.editAnswer(QUESTION_ID, 'Edición atómica válida.', ORGANIZER_ID);
      expect(callOrder).toEqual([
        'find:pre-tx',
        'moderate',
        'tx:begin',
        'lock',
        'find:tx',
        'write:edit',
        'outbox',
        'tx:commit',
      ]);
      expect(txLog.lock).toBeDefined();
      expect(txLog.find).toBe(txLog.lock);
      expect(txLog.write).toBe(txLog.lock);
      expect(txLog.outbox).toBe(txLog.lock);
    });

    it('reports answerUpdatedAt=null and isEdited=false for original/historical answers and real timestamp after editing', async () => {
      const answeredAt = new Date('2026-12-17T08:00:00.000Z');
      const editedAt = new Date('2026-12-17T11:30:00.000Z');
      let clock = answeredAt;
      let storedAnswer: string | null = null;
      let storedAnsweredAt: Date | null = null;
      let storedIsEdited: boolean | undefined = false;
      let storedAnswerUpdatedAt: Date | null | undefined = null;

      const uow = createPrismaUnitOfWork({
        $transaction: async (fn) => fn({}),
      });

      const repo: IQaRepository = {
        ...mockRepository,
        findPublicQuestionsByEvent: async () => [
          {
            id: QUESTION_ID,
            eventId: EVENT_ID,
            userId: 'student-author',
            authorName: 'Carlos',
            question: '¿Se entrega certificado?',
            answer: storedAnswer,
            answeredBy: storedAnswer ? ORGANIZER_ID : null,
            answeredAt: storedAnsweredAt,
            isEdited: storedIsEdited,
            answerUpdatedAt: storedAnswerUpdatedAt,
            isPublic: true,
            createdAt: new Date('2026-12-17T07:00:00.000Z'),
          },
          {
            // Legacy historical record: answeredAt present without isEdited/answerUpdatedAt
            id: 'qqqqqqqq-2222-4222-8222-222222222222',
            eventId: EVENT_ID,
            userId: 'student-legacy',
            authorName: 'Ana',
            question: '¿Habrá transmisión?',
            answer: 'Respuesta histórica sin edición.',
            answeredBy: ORGANIZER_ID,
            answeredAt: new Date('2026-10-01T14:00:00.000Z'),
            isPublic: true,
            createdAt: new Date('2026-10-01T13:00:00.000Z'),
          },
        ],
        findQuestionWithEventById: async () => ({
          id: QUESTION_ID,
          eventId: EVENT_ID,
          userId: 'student-author',
          authorEmail: 'author@mail.escuelaing.edu.co',
          answer: storedAnswer,
          answeredAt: storedAnsweredAt,
          isEdited: storedIsEdited ?? false,
          answerUpdatedAt: storedAnswerUpdatedAt ?? null,
          isPublic: true,
          event: { title: 'Simposio ECI', organizerId: ORGANIZER_ID, status: 'PUBLICADO' },
        }),
        answerQuestion: async (data) => {
          storedAnswer = data.answer;
          storedAnsweredAt = data.answeredAt;
          storedIsEdited = false;
          storedAnswerUpdatedAt = null;
          return {
            id: QUESTION_ID,
            eventId: EVENT_ID,
            userId: 'student-author',
            authorName: 'Carlos',
            question: '¿Se entrega certificado?',
            answer: storedAnswer,
            answeredBy: data.answeredBy,
            answeredAt: storedAnsweredAt,
            isEdited: false,
            answerUpdatedAt: null,
            isPublic: true,
            createdAt: new Date('2026-12-17T07:00:00.000Z'),
          };
        },
        editAnswer: async (data) => {
          storedAnswer = data.answer;
          storedIsEdited = true;
          storedAnswerUpdatedAt = data.answerUpdatedAt;
          return {
            id: QUESTION_ID,
            eventId: EVENT_ID,
            userId: 'student-author',
            authorName: 'Carlos',
            question: '¿Se entrega certificado?',
            answer: storedAnswer,
            answeredBy: data.answeredBy,
            answeredAt: storedAnsweredAt,
            isEdited: true,
            answerUpdatedAt: storedAnswerUpdatedAt,
            isPublic: true,
            createdAt: new Date('2026-12-17T07:00:00.000Z'),
          };
        },
      };

      const qaService = new QaServiceImpl(repo, () => clock, uow);

      // 1. Original answer: isEdited=false and answerUpdatedAt=null (never uses answeredAt)
      const original = await qaService.answerQuestion(
        QUESTION_ID,
        'Sí, se entrega certificado digital.',
        ORGANIZER_ID,
      );
      expect(original.isEdited).toBe(false);
      expect(original.answeredAt).toBe(answeredAt.toISOString());
      expect(original.answerUpdatedAt).toBeNull();

      // 2 and 3. Historical answer without answerUpdatedAt also returns isEdited=false and answerUpdatedAt=null
      const listBeforeEdit = await qaService.getQuestionsByEvent(EVENT_ID);
      expect(listBeforeEdit[0]).toMatchObject({
        id: QUESTION_ID,
        isEdited: false,
        answeredAt: answeredAt.toISOString(),
        answerUpdatedAt: null,
      });
      expect(listBeforeEdit[1]).toMatchObject({
        id: 'qqqqqqqq-2222-4222-8222-222222222222',
        isEdited: false,
        answeredAt: '2026-10-01T14:00:00.000Z',
        answerUpdatedAt: null,
      });

      // 4. Edited answer: isEdited=true and real edit timestamp
      clock = editedAt;
      const edited = await qaService.editAnswer(
        QUESTION_ID,
        'Sí, se entrega certificado PDF firmado.',
        ORGANIZER_ID,
      );
      expect(edited.isEdited).toBe(true);
      expect(edited.answeredAt).toBe(answeredAt.toISOString());
      expect(edited.answerUpdatedAt).toBe(editedAt.toISOString());
    });
  });
});

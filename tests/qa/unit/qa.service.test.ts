import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QaServiceImpl, type IQaRepository } from '../../../src/modules/qa';
import type { ITransactionalOutboxWriter, TransactionalNotificationDraft } from '../../../src/shared/application/outbox';
import { createPrismaUnitOfWork } from '../../../src/shared/persistence/prisma-transaction';
import {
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
      createQuestion: async (data) => ({
        id: 'new-q-id',
        ...data,
        answer: null,
        answeredBy: null,
        answeredAt: null,
        createdAt: new Date(),
      }),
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
    };

    service = new QaServiceImpl(mockRepository);
  });

  describe('getQuestionsByEvent', () => {
    it('retorna preguntas públicas del evento', async () => {
      const list = await service.getQuestionsByEvent(EVENT_ID);
      expect(list).toHaveLength(1);
      expect(list[0].question).toContain('parqueadero');
      expect(list[0].answer).toContain('bloque L');
    });

    it('oculta BORRADOR incluso para APROBADOR y ADMINISTRADOR (404), permitiendo otros no publicados a organizador, APROBADOR o ADMINISTRADOR', async () => {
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
    it('publica pregunta asociada al evento', async () => {
      const q = await service.askQuestion(EVENT_ID, 'u-student-2', 'María', '¿Se entrega certificado?');
      expect(q.question).toBe('¿Se entrega certificado?');
      expect(q.authorName).toBe('María');
      expect(q.answer).toBeNull();
    });

    it('lanza ResourceNotFoundException si el evento no existe', async () => {
      await expect(
        service.askQuestion('evento-inexistente', 'u-student-2', 'María', '¿Pregunta?'),
      ).rejects.toThrow(ResourceNotFoundException);
    });
  });

  describe('answerQuestion (propiedad exclusiva)', () => {
    it('permite responder únicamente al organizador del evento', async () => {
      const answered = await service.answerQuestion(
        QUESTION_ID,
        'Sí, se enviará por correo.',
        ORGANIZER_ID,
      );
      expect(answered.answer).toBe('Sí, se enviará por correo.');
      expect(answered.answeredBy).toBe(ORGANIZER_ID);
    });

    it('bloquea con ForbiddenException (403) a usuarios no organizadores, incluso administradores o aprobadores', async () => {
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

    it('lanza ResourceNotFoundException (404) si la pregunta no existe o no es pública', async () => {
      await expect(
        service.answerQuestion('inexistente', 'Respuesta', ORGANIZER_ID),
      ).rejects.toThrow(ResourceNotFoundException);

      state.isPublic = false;
      await expect(
        service.answerQuestion(QUESTION_ID, 'Respuesta', ORGANIZER_ID),
      ).rejects.toThrow(ResourceNotFoundException);
    });

    it('lanza ConflictException (409) si el evento está CANCELADO o ARCHIVADO', async () => {
      state.eventStatus = 'CANCELADO';
      await expect(
        service.answerQuestion(QUESTION_ID, 'Respuesta tardía', ORGANIZER_ID),
      ).rejects.toThrow(ConflictException);

      state.eventStatus = 'ARCHIVADO';
      await expect(
        service.answerQuestion(QUESTION_ID, 'Respuesta tardía', ORGANIZER_ID),
      ).rejects.toThrow(ConflictException);
    });

    it('propaga errores del repositorio en consultas y mutaciones', async () => {
      const failingRepo: IQaRepository = {
        ...mockRepository,
        findPublicQuestionsByEvent: async () => {
          throw new Error('QA read failed');
        },
        answerQuestion: async () => {
          throw new Error('QA write failed');
        },
      };
      const failingService = new QaServiceImpl(failingRepo);

      await expect(failingService.getQuestionsByEvent(EVENT_ID)).rejects.toThrow('QA read failed');
      await expect(
        failingService.answerQuestion(QUESTION_ID, 'Respuesta', ORGANIZER_ID),
      ).rejects.toThrow('QA write failed');
    });
  });

  describe('PR-3.3 Atomic Unit of Work & Outbox (QA_NEW_QUESTION / QA_QUESTION_ANSWERED)', () => {
    it('encola notificaciones con claves deterministas dentro de IUnitOfWork y revierte si falla el outbox', async () => {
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
});

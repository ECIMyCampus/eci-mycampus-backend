import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it } from 'vitest';
import { QaServiceImpl } from '../../../src/modules/qa/services/qa.service';
import {
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';

interface MockQuestionRow {
  id: string;
  eventId: string;
  userId: string;
  authorName: string;
  question: string;
  answer: string | null;
  answeredBy: string | null;
  answeredAt: Date | null;
  isPublic: boolean;
  createdAt: Date;
}

interface FakeQaPrisma {
  event: {
    findUnique: (args: { where: { id: string } }) => Promise<{
      id: string;
      status: string;
      organizerId: string;
    } | null>;
  };
  eventQuestion: {
    findMany: () => Promise<MockQuestionRow[]>;
    create: (args: {
      data: {
        eventId: string;
        userId: string;
        authorName: string;
        question: string;
        isPublic: boolean;
      };
    }) => Promise<MockQuestionRow>;
    findUnique: (args: { where: { id: string } }) => Promise<{
      id: string;
      eventId: string;
      isPublic: boolean;
      event: { organizerId: string; status: string };
    } | null>;
    update: (args: {
      data: { answer: string; answeredBy: string; answeredAt: Date };
    }) => Promise<MockQuestionRow>;
  };
}

describe('QA Service (MC-QA-RF-01, MC-QA-RF-02A, CI-05, D-51)', () => {
  let service: QaServiceImpl;
  let fakePrisma: FakeQaPrisma;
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

    fakePrisma = {
      event: {
        findUnique: async ({ where }) => {
          if (where.id === EVENT_ID) {
            return { id: EVENT_ID, status: state.eventStatus, organizerId: ORGANIZER_ID };
          }
          return null;
        },
      },
      eventQuestion: {
        findMany: async () => [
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
        create: async ({ data }) => ({
          id: 'new-q-id',
          ...data,
          answer: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: new Date(),
        }),
        findUnique: async ({ where }) => {
          if (where.id === QUESTION_ID) {
            return {
              id: QUESTION_ID,
              eventId: EVENT_ID,
              isPublic: state.isPublic,
              event: { organizerId: ORGANIZER_ID, status: state.eventStatus },
            };
          }
          return null;
        },
        update: async ({ data }) => ({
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
      },
    };

    service = new QaServiceImpl(fakePrisma as unknown as PrismaClient);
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
  });
});

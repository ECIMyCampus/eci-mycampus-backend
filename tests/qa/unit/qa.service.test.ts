import { describe, expect, it, beforeEach } from 'vitest';
import { QaServiceImpl } from '../../../src/modules/qa/services/qa.service';
import { ForbiddenException, ResourceNotFoundException } from '../../../src/shared/errors/app.exception';

describe('QA Service (RF-COM-01 Canal interactivo de preguntas y respuestas)', () => {
  let service: QaServiceImpl;
  let fakePrisma: any;

  const EVENT_ID = '11111111-1111-4111-8111-111111111111';
  const QUESTION_ID = 'qqqqqqqq-1111-4111-8111-111111111111';
  const ORGANIZER_ID = 'u-organizer';

  beforeEach(() => {
    fakePrisma = {
      event: {
        findUnique: async ({ where }: any) => {
          if (where.id === EVENT_ID) {
            return { id: EVENT_ID, status: 'PUBLICADO', organizerId: ORGANIZER_ID };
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
        create: async ({ data }: any) => ({
          id: 'new-q-id',
          ...data,
          answer: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: new Date(),
        }),
        findUnique: async ({ where }: any) => {
          if (where.id === QUESTION_ID) {
            return {
              id: QUESTION_ID,
              eventId: EVENT_ID,
              event: { organizerId: ORGANIZER_ID },
            };
          }
          return null;
        },
        update: async ({ data }: any) => ({
          id: QUESTION_ID,
          eventId: EVENT_ID,
          userId: 'student-1',
          authorName: 'Carlos',
          question: '¿Hay parqueadero disponible?',
          answer: data.answer,
          answeredBy: data.answeredBy,
          answeredAt: data.answeredAt,
          isPublic: true,
          createdAt: new Date(),
        }),
      },
    };

    service = new QaServiceImpl(fakePrisma);
  });

  describe('getQuestionsByEvent', () => {
    it('retorna preguntas públicas del evento', async () => {
      const list = await service.getQuestionsByEvent(EVENT_ID);
      expect(list).toHaveLength(1);
      expect(list[0].question).toContain('parqueadero');
      expect(list[0].answer).toContain('bloque L');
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

  describe('answerQuestion', () => {
    it('permite responder al organizador del evento', async () => {
      const answered = await service.answerQuestion(
        QUESTION_ID,
        'Sí, se enviará por correo.',
        ORGANIZER_ID,
        'DOCENTE',
      );
      expect(answered.answer).toBe('Sí, se enviará por correo.');
      expect(answered.answeredBy).toBe(ORGANIZER_ID);
    });

    it('permite responder a un ADMIN', async () => {
      const answered = await service.answerQuestion(
        QUESTION_ID,
        'Respuesta administrativa.',
        'admin-user',
        'ADMIN',
      );
      expect(answered.answer).toBe('Respuesta administrativa.');
    });

    it('bloquea con ForbiddenException a un usuario no organizador', async () => {
      await expect(
        service.answerQuestion(QUESTION_ID, 'Intento', 'otro-estudiante', 'ESTUDIANTE'),
      ).rejects.toThrow(ForbiddenException);
    });
  });
});

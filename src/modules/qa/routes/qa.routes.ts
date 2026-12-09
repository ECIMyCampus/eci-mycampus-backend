import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireAuth } from '../../../shared/security/auth.guard';
import type { QaController } from '../controllers/qa.controller';
import {
  AnswerQuestionRequestSchema,
  AskQuestionRequestSchema,
  EventQuestionResponseSchema,
} from '../models/dto/qa.dto';

export function qaRoutes(controller: QaController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    // Listado de preguntas y respuestas de un evento (requiere sesión) (MC-ACC-RF-05, MC-QA-RF-01)
    app.get<{ Params: { id: string } }>(
      '/events/:id/questions',
      {
        schema: {
          tags: ['Preguntas y Respuestas'],
          summary: 'Listar preguntas logísticas de un evento para la comunidad autenticada (MC-QA-RF-01)',
          params: z.object({ id: z.string().uuid() }),
          response: {
            200: z.array(EventQuestionResponseSchema),
            401: ErrorResponseSchema,
            404: ErrorResponseSchema,
          },
        },
        preHandler: requireAuth,
      },
      controller.getEventQuestions,
    );

    // Publicar pregunta (requiere autenticación)
    app.post<{ Params: { id: string }; Body: { question: string } }>(
      '/events/:id/questions',
      {
        schema: {
          tags: ['Preguntas y Respuestas'],
          summary: 'Formular pregunta logística sobre una actividad (MC-QA-RF-01)',
          params: z.object({ id: z.string().uuid() }),
          body: AskQuestionRequestSchema,
          response: {
            201: EventQuestionResponseSchema,
            400: ErrorResponseSchema,
            401: ErrorResponseSchema,
            404: ErrorResponseSchema,
          },
        },
        preHandler: requireAuth,
      },
      controller.askQuestion,
    );

    // Responder pregunta (exclusivamente organizador del evento; MC-QA-RF-02A, CI-05)
    app.post<{ Params: { questionId: string }; Body: { answer: string } }>(
      '/questions/:questionId/answer',
      {
        schema: {
          tags: ['Preguntas y Respuestas'],
          summary: 'Responder formalmente a una pregunta de logística como organizador (MC-QA-RF-02A)',
          params: z.object({ questionId: z.string().uuid() }),
          body: AnswerQuestionRequestSchema,
          response: {
            200: EventQuestionResponseSchema,
            400: ErrorResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
            404: ErrorResponseSchema,
            409: ErrorResponseSchema,
          },
        },
        preHandler: requireAuth,
      },
      controller.answerQuestion,
    );
  };
}

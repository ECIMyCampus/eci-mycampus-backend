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
  ListQuestionsQuerySchema,
  QuestionVisibilityResponseSchema,
  SetQuestionVisibilityRequestSchema,
  type ListQuestionsQueryDTO,
  type SetQuestionVisibilityRequestDTO,
} from '../models/dto/qa.dto';

export function qaRoutes(controller: QaController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    // Listado de preguntas y respuestas de un evento (requiere sesión) (MC-ACC-RF-05, MC-QA-RF-01)
    app.get<{ Params: { id: string }; Querystring: ListQuestionsQueryDTO }>(
      '/events/:id/questions',
      {
        schema: {
          tags: ['Preguntas y Respuestas'],
          summary: 'Listar preguntas logísticas de un evento para la comunidad autenticada (MC-QA-RF-01)',
          params: z.object({ id: z.string().uuid() }),
          querystring: ListQuestionsQuerySchema,
          response: {
            200: z.array(EventQuestionResponseSchema),
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
            404: ErrorResponseSchema,
          },
        },
        preHandler: requireAuth,
      },
      controller.getEventQuestions,
    );

    // Publicar pregunta con moderación externa + fallback es-CO (MC-QA-RF-01, D-52)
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
            409: ErrorResponseSchema,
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

    // Editar respuesta existente (exclusivamente organizador, notifica solo al autor; MC-QA-RF-02A, D-51)
    app.patch<{ Params: { questionId: string }; Body: { answer: string } }>(
      '/questions/:questionId/answer',
      {
        schema: {
          tags: ['Preguntas y Respuestas'],
          summary: 'Editar respuesta existente en Q&A como organizador (MC-QA-RF-02A, D-51)',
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
      controller.editAnswer,
    );

    // Ocultar o restaurar visibilidad lógica de una pregunta (organizador o APROBADOR; MC-QA-RF-02B)
    app.patch<{ Params: { questionId: string }; Body: SetQuestionVisibilityRequestDTO }>(
      '/questions/:questionId/visibility',
      {
        schema: {
          tags: ['Preguntas y Respuestas'],
          summary: 'Ocultar o restaurar lógicamente una pregunta inapropiada (MC-QA-RF-02B)',
          params: z.object({ questionId: z.string().uuid() }),
          body: SetQuestionVisibilityRequestSchema,
          response: {
            200: QuestionVisibilityResponseSchema,
            400: ErrorResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
            404: ErrorResponseSchema,
          },
        },
        preHandler: requireAuth,
      },
      controller.setQuestionVisibility,
    );
  };
}

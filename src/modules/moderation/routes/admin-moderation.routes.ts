import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireCapabilities } from '../../../shared/security/auth.guard';
import type { ModerationController } from '../controllers/moderation.controller';
import {
  type EventIdParamDTO,
  EventIdParamSchema,
  type SetEventFeaturedRequestDTO,
  SetEventFeaturedRequestSchema,
} from '../models/dto/request/moderation.request.dto';
import { SetEventFeaturedResponseSchema } from '../models/dto/response/moderation.response.dto';

/**
 * Canonical administrative moderation routes under `/api/v1/admin/moderation/*` (PR-4.1 / MC-RAD-RF-02).
 */
export function adminModerationRoutes(controller: ModerationController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    const requireApprover = requireCapabilities('APROBADOR');

    app.patch<{ Params: EventIdParamDTO; Body: SetEventFeaturedRequestDTO }>(
      '/events/:id/featured',
      {
        schema: {
          tags: ['Moderación'],
          summary: 'Marcar o desmarcar evento publicado como destacado institucionalmente (MC-RAD-RF-02, D-13)',
          params: EventIdParamSchema,
          body: SetEventFeaturedRequestSchema,
          response: {
            200: SetEventFeaturedResponseSchema,
            400: ErrorResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
            404: ErrorResponseSchema,
            409: ErrorResponseSchema,
          },
        },
        preHandler: requireApprover,
      },
      controller.setEventFeatured,
    );
  };
}

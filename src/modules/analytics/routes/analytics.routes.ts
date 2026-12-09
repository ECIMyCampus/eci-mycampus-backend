import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireCapabilities } from '../../../shared/security/auth.guard';
import type { AnalyticsController } from '../controllers/analytics.controller';
import { AnalyticsOverviewResponseSchema } from '../models/dto/analytics.dto';

export function analyticsRoutes(controller: AnalyticsController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    app.get<{ Querystring: { tenantId?: string } }>(
      '/dashboard',
      {
        schema: {
          tags: ['Analytics'],
          summary: 'Obtener tablero analítico institucional y métricas de eventos (MC-ADM-RF-03, RF-ANL-01)',
          querystring: z.object({
            tenantId: z.string().optional(),
          }),
          response: {
            200: AnalyticsOverviewResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
          },
        },
        preHandler: requireCapabilities('APROBADOR', 'ADMINISTRADOR'),
      },
      controller.getDashboard,
    );
  };
}

import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireRoles } from '../../../shared/security/auth.guard';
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
          summary: 'Obtener tablero analítico institucional y métricas de eventos (RF-ANL-01, RF-TEN-01)',
          querystring: z.object({
            tenantId: z.string().optional(),
          }),
          response: {
            200: AnalyticsOverviewResponseSchema,
          },
        },
        preHandler: requireRoles('ADMIN', 'MODERADOR', 'DOCENTE'),
      },
      controller.getDashboard,
    );
  };
}

import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireCapabilities } from '../../../shared/security/auth.guard';
import type { AnalyticsController } from '../controllers/analytics.controller';
import {
  AnalyticsDashboardQuerySchema,
  AnalyticsOverviewResponseSchema,
  type AnalyticsDashboardQueryDTO,
} from '../models/dto/analytics.dto';

export function analyticsRoutes(controller: AnalyticsController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    app.get<{ Querystring: AnalyticsDashboardQueryDTO }>(
      '/dashboard',
      {
        schema: {
          tags: ['Analytics'],
          summary: 'Obtener tablero analítico institucional y métricas de eventos (MC-ADM-RF-03, RF-ANL-01)',
          querystring: AnalyticsDashboardQuerySchema,
          response: {
            200: AnalyticsOverviewResponseSchema,
            400: ErrorResponseSchema,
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

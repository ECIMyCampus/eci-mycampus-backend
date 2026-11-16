import type { FastifyReply, FastifyRequest } from 'fastify';
import type { IAnalyticsService } from '../services/analytics.service';

export class AnalyticsController {
  constructor(private readonly analyticsService: IAnalyticsService) {}

  getDashboard = async (
    request: FastifyRequest<{ Querystring: { tenantId?: string } }>,
    reply: FastifyReply,
  ) => {
    const tenantId = request.query?.tenantId || 'ECI';
    const result = await this.analyticsService.getAggregatedDashboard(tenantId);
    return reply.status(200).send(result);
  };
}

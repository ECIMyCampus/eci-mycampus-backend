import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type { IAnalyticsService } from '../services/analytics.service';

export class AnalyticsController {
  constructor(private readonly analyticsService: IAnalyticsService) {}

  getDashboard = async (
    request: FastifyRequest<{ Querystring: { tenantId?: string } }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const tenantId = request.query?.tenantId || 'ECI';
    const result = await this.analyticsService.getAggregatedDashboard(tenantId, actor);
    return reply.status(200).send(result);
  };
}

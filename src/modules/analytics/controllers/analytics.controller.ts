import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type { AnalyticsDashboardQueryDTO } from '../models/dto/analytics.dto';
import type { IAnalyticsService } from '../services/analytics.service';

export class AnalyticsController {
  constructor(private readonly analyticsService: IAnalyticsService) {}

  getDashboard = async (
    request: FastifyRequest<{ Querystring: AnalyticsDashboardQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const tenantId = request.query?.tenantId || 'ECI';
    const result = await this.analyticsService.getAggregatedDashboard(tenantId, actor, {
      from: request.query?.from,
      to: request.query?.to,
    });
    return reply.status(200).send(result);
  };
}

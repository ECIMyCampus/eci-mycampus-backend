import type { AuthorizedActor } from '../../../shared/security/identity';
import type { AnalyticsOverviewResponseDTO } from '../models/dto/analytics.dto';

export type AnalyticsActor = AuthorizedActor;

export interface IAnalyticsService {
  getAggregatedDashboard(tenantId: string, actor: AnalyticsActor): Promise<AnalyticsOverviewResponseDTO>;
}

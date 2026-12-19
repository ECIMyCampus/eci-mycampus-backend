import type { AuthorizedActor } from '../../../shared/security/identity';
import type { AnalyticsOverviewResponseDTO } from '../models/dto/analytics.dto';

export type AnalyticsActor = AuthorizedActor;

export interface AnalyticsDateRangeInput {
  from?: string;
  to?: string;
}

export interface IAnalyticsService {
  getAggregatedDashboard(
    tenantId: string,
    actor: AnalyticsActor,
    dateRange?: AnalyticsDateRangeInput,
  ): Promise<AnalyticsOverviewResponseDTO>;
}

/** Public entrypoint for the `admin` Bounded Context (consolidating Analytics and Audit). */
export { createAdminModules, type AdminModuleDependencies } from './module';
export {
  createAnalyticsModule,
  analyticsHttpModule,
  AnalyticsServiceImpl,
  PrismaAnalyticsRepository,
  type AnalyticsActor,
  type AnalyticsDashboardData,
  type AnalyticsHttpDependencies,
  type AnalyticsModuleDependencies,
  type IAnalyticsRepository,
  type IAnalyticsService,
} from '../analytics';
export {
  createAuditModule,
  auditHttpModule,
  AuditServiceImpl,
  PrismaAuditRepository,
  type AuditActor,
  type AuditHttpDependencies,
  type AuditModuleDependencies,
  type IAuditRepository,
  type IAuditService,
} from '../audit';

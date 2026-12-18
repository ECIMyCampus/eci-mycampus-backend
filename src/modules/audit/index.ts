/** Single public entrypoint of the `audit` module (consolidated under `admin`). */
export {
  createAuditModule,
  auditHttpModule,
  type AuditHttpDependencies,
  type AuditModuleDependencies,
} from './module';
export type { AuditActor, IAuditService } from './services/audit.service';
export { AuditServiceImpl } from './services/impl/audit.service.impl';
export type { IAuditRepository } from './repositories/audit.repository';
export { PrismaAuditRepository } from './repositories/prisma/prisma-audit.repository';
export type { IAuditRetentionRepository } from './repositories/audit-retention.repository';
export { PrismaAuditRetentionRepository } from './repositories/prisma/prisma-audit-retention.repository';
export {
  AUDIT_RETENTION_DAYS,
  AUDIT_RETENTION_MS,
  AuditRetentionService,
  DEFAULT_AUDIT_PURGE_BATCH_SIZE,
  DEFAULT_AUDIT_PURGE_MAX_BATCHES_PER_TICK,
  type AuditPurgeSummary,
  type AuditRetentionRunContext,
  type AuditRetentionServiceOptions,
} from './services/impl/audit-retention.service';

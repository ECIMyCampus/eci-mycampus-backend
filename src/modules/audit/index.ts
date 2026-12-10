/** Única API pública del módulo audit (capacidad consolidada en admin). */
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

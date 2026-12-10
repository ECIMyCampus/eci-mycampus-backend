import type { PrismaClient } from '@prisma/client';
import type { AppModule } from '../../shared/http/app-module';
import { createAnalyticsModule, type IAnalyticsRepository } from '../analytics';
import { createAuditModule, type IAuditRepository } from '../audit';

export interface AdminModuleDependencies {
  prisma?: PrismaClient;
  analyticsRepository?: IAnalyticsRepository;
  auditRepository?: IAuditRepository;
}

/**
 * Consolidates Analytics and Audit capabilities under the `admin` Bounded Context
 * while keeping Moderation independent.
 */
export function createAdminModules(deps: AdminModuleDependencies): AppModule[] {
  return [
    createAnalyticsModule({
      prisma: deps.prisma,
      analyticsRepository: deps.analyticsRepository,
    }),
    createAuditModule(
      deps.auditRepository
        ? { auditRepository: deps.auditRepository }
        : deps.prisma
          ? { prisma: deps.prisma }
          : (() => {
              throw new Error('Admin module requires either auditRepository or prisma.');
            })(),
    ),
  ];
}

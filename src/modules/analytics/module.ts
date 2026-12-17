import type { PrismaClient } from '@prisma/client';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { AnalyticsController } from './controllers/analytics.controller';
import type { IAnalyticsRepository } from './repositories/analytics.repository';
import { PrismaAnalyticsRepository } from './repositories/prisma/prisma-analytics.repository';
import { analyticsRoutes } from './routes/analytics.routes';
import type { IAnalyticsService } from './services/analytics.service';
import { AnalyticsServiceImpl } from './services/impl/analytics.service.impl';

const ERROR_MESSAGES: ErrorMessages = {
  validation: 'Parámetros de consulta analítica inválidos.',
  serialization: 'Error al serializar el resultado analítico.',
  uniqueConflict: 'Conflicto de unicidad en métricas.',
  recordNotFound: 'Información analítica no encontrada.',
};

export interface AnalyticsHttpDependencies {
  analyticsService: IAnalyticsService;
}

export function analyticsHttpModule({ analyticsService }: AnalyticsHttpDependencies): AppModule {
  const controller = new AnalyticsController(analyticsService);

  return {
    prefix: '/api/v1/analytics',
    routes: analyticsRoutes(controller),
    errorMessages: ERROR_MESSAGES,
  };
}

export function adminAnalyticsHttpModule({ analyticsService }: AnalyticsHttpDependencies): AppModule {
  const controller = new AnalyticsController(analyticsService);

  return {
    prefix: '/api/v1/admin/analytics',
    routes: analyticsRoutes(controller),
    errorMessages: ERROR_MESSAGES,
  };
}

export interface AnalyticsModuleDependencies {
  prisma?: PrismaClient;
  analyticsRepository?: IAnalyticsRepository;
}

function resolveAnalyticsService(deps: AnalyticsModuleDependencies): IAnalyticsService {
  const repository =
    deps.analyticsRepository ??
    (() => {
      if (!deps.prisma) {
        throw new Error('Analytics module requires either analyticsRepository or prisma.');
      }
      return new PrismaAnalyticsRepository(deps.prisma);
    })();
  return new AnalyticsServiceImpl(repository);
}

export function createAnalyticsModule(deps: AnalyticsModuleDependencies): AppModule {
  return analyticsHttpModule({ analyticsService: resolveAnalyticsService(deps) });
}

export function createAdminAnalyticsModule(deps: AnalyticsModuleDependencies): AppModule {
  return adminAnalyticsHttpModule({ analyticsService: resolveAnalyticsService(deps) });
}

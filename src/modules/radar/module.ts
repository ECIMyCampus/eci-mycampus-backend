import type { PrismaClient } from '@prisma/client';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { RadarController } from './controllers/radar.controller';
import { PrismaRadarRepository } from './repositories/prisma/prisma-radar.repository';
import { radarRoutes } from './routes/radar.routes';
import type { IRadarService } from './services/radar.service';
import { RadarServiceImpl } from './services/impl/radar.service.impl';

const ERROR_MESSAGES: ErrorMessages = {
  validation: 'La solicitud al radar contiene filtros o parámetros inválidos.',
  serialization: 'Ocurrió un error inesperado al procesar el feed del radar.',
  uniqueConflict: 'Conflicto en la consulta del radar.',
  recordNotFound: 'El recurso solicitado en el radar no fue encontrado.',
};

export interface RadarHttpDependencies {
  radarService: IRadarService;
}

export function radarHttpModule({ radarService }: RadarHttpDependencies): AppModule {
  const controller = new RadarController(radarService);

  return {
    prefix: '/api/v1/radar',
    routes: radarRoutes(controller),
    errorMessages: ERROR_MESSAGES,
  };
}

export interface RadarModuleDependencies {
  prisma: PrismaClient;
}

export function createRadarModule(deps: RadarModuleDependencies): AppModule {
  const repository = new PrismaRadarRepository(deps.prisma);
  const service = new RadarServiceImpl(repository);
  return radarHttpModule({ radarService: service });
}

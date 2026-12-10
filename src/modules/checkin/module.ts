import type { PrismaClient } from '@prisma/client';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { CheckinController } from './controllers/checkin.controller';
import type { ICheckinRepository } from './repositories/checkin.repository';
import { PrismaCheckinRepository } from './repositories/prisma/prisma-checkin.repository';
import { checkinRoutes } from './routes/checkin.routes';
import type { ICheckinService } from './services/checkin.service';
import { CheckinServiceImpl } from './services/impl/checkin.service.impl';

const ERROR_MESSAGES: ErrorMessages = {
  validation: 'Parámetros de check-in o token QR inválidos.',
  serialization: 'Error al serializar el resultado del check-in.',
  uniqueConflict: 'La credencial ya fue registrada.',
  recordNotFound: 'La inscripción o credencial no existe.',
};

export interface CheckinHttpDependencies {
  checkinService: ICheckinService;
}

export function checkinHttpModule({ checkinService }: CheckinHttpDependencies): AppModule {
  const controller = new CheckinController(checkinService);

  return {
    prefix: '/api/v1/checkin',
    routes: checkinRoutes(controller),
    errorMessages: ERROR_MESSAGES,
  };
}

export interface CheckinModuleDependencies {
  prisma?: PrismaClient;
  checkinRepository?: ICheckinRepository;
  hmacSecret: string;
}

export function createCheckinModule(deps: CheckinModuleDependencies): AppModule {
  const repository =
    deps.checkinRepository ??
    (() => {
      if (!deps.prisma) {
        throw new Error('Checkin module requires either checkinRepository or prisma.');
      }
      return new PrismaCheckinRepository(deps.prisma);
    })();
  const service = new CheckinServiceImpl(repository, deps.hmacSecret);
  return checkinHttpModule({ checkinService: service });
}

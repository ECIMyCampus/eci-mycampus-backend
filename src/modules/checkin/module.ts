import type { PrismaClient } from '@prisma/client';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { CheckinController } from './controllers/checkin.controller';
import { checkinRoutes } from './routes/checkin.routes';
import type { ICheckinService } from './services/checkin.service';
import { CheckinServiceImpl } from './services/checkin.service';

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
  prisma: PrismaClient;
  hmacSecret?: string;
}

export function createCheckinModule(deps: CheckinModuleDependencies): AppModule {
  const service = new CheckinServiceImpl(deps.prisma, deps.hmacSecret);
  return checkinHttpModule({ checkinService: service });
}

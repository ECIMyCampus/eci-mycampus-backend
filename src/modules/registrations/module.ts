import type { PrismaClient } from '@prisma/client';
import type { ITransactionalOutboxWriter } from '../../shared/application/outbox';
import type { IUnitOfWork } from '../../shared/application/unit-of-work';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { createPrismaUnitOfWork } from '../../shared/persistence/prisma-transaction';
import { PrismaTransactionalOutboxWriter, type INotificationsService } from '../notifications';
import { RegistrationsController } from './controllers/registrations.controller';
import { PrismaRegistrationRepository } from './repositories/prisma/prisma-registration.repository';
import { registrationsRoutes } from './routes/registrations.routes';
import type { IRegistrationsService } from './services/registrations.service';
import { RegistrationsServiceImpl } from './services/impl/registrations.service.impl';

const ERROR_MESSAGES: ErrorMessages = {
  validation: 'La solicitud contiene parámetros de inscripción inválidos.',
  serialization: 'Ocurrió un error inesperado al procesar la inscripción.',
  uniqueConflict: 'El usuario ya cuenta con una inscripción activa en este evento.',
  recordNotFound: 'El evento o la inscripción solicitada no existe.',
};

export interface RegistrationsHttpDependencies {
  registrationsService: IRegistrationsService;
}

export function registrationsHttpModule({ registrationsService }: RegistrationsHttpDependencies): AppModule {
  const controller = new RegistrationsController(registrationsService);

  return {
    prefix: '/api/v1/registrations',
    routes: registrationsRoutes(controller),
    errorMessages: ERROR_MESSAGES,
  };
}

export interface RegistrationsModuleDependencies {
  prisma: PrismaClient;
  notificationsService?: INotificationsService;
  registrationsService?: IRegistrationsService;
  unitOfWork?: IUnitOfWork;
  outboxWriter?: ITransactionalOutboxWriter;
}

export function createRegistrationsModule(deps: RegistrationsModuleDependencies): AppModule {
  const unitOfWork = deps.unitOfWork ?? createPrismaUnitOfWork(deps.prisma);
  const outboxWriter = deps.outboxWriter ?? new PrismaTransactionalOutboxWriter(deps.prisma);
  const service =
    deps.registrationsService ??
    new RegistrationsServiceImpl(
      new PrismaRegistrationRepository(deps.prisma),
      deps.notificationsService,
      undefined,
      unitOfWork,
      outboxWriter,
    );
  return registrationsHttpModule({ registrationsService: service });
}

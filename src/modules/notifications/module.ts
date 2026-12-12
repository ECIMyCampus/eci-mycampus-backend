import type { PrismaClient } from '@prisma/client';
import type { IUnitOfWork } from '../../shared/application/unit-of-work';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { createPrismaUnitOfWork } from '../../shared/persistence/prisma-transaction';
import { NotificationsController } from './controllers/notifications.controller';
import { PrismaNotificationRepository } from './repositories/prisma/prisma-notification.repository';
import { PrismaTransactionalOutboxWriter } from './repositories/prisma/prisma-transactional-outbox.writer';
import { notificationsRoutes } from './routes/notifications.routes';
import type { INotificationsService } from './services/notifications.service';
import { NotificationsServiceImpl } from './services/impl/notifications.service.impl';

const ERROR_MESSAGES: ErrorMessages = {
  validation: 'La solicitud contiene parámetros de notificación inválidos.',
  serialization: 'Ocurrió un error inesperado al procesar las notificaciones.',
  uniqueConflict: 'La notificación ya existe.',
  recordNotFound: 'La notificación solicitada no existe o no pertenece al usuario.',
};

export interface NotificationsHttpDependencies {
  notificationsService: INotificationsService;
}

export function notificationsHttpModule({ notificationsService }: NotificationsHttpDependencies): AppModule {
  const controller = new NotificationsController(notificationsService);

  return {
    prefix: '/api/v1/notifications',
    routes: notificationsRoutes(controller),
    errorMessages: ERROR_MESSAGES,
  };
}

export interface NotificationsModuleDependencies {
  prisma: PrismaClient;
  unitOfWork?: IUnitOfWork;
  outboxWriter?: PrismaTransactionalOutboxWriter;
}

export function createNotificationsModule(deps: NotificationsModuleDependencies): AppModule {
  const repository = new PrismaNotificationRepository(deps.prisma);
  const unitOfWork = deps.unitOfWork ?? createPrismaUnitOfWork(deps.prisma);
  const outboxWriter = deps.outboxWriter ?? new PrismaTransactionalOutboxWriter(deps.prisma);
  const service = new NotificationsServiceImpl(repository, unitOfWork, outboxWriter);
  return notificationsHttpModule({ notificationsService: service });
}

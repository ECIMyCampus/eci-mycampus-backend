import type { PrismaClient } from '@prisma/client';
import type { ITransactionalOutboxWriter } from '../../shared/application/outbox';
import type { IUnitOfWork } from '../../shared/application/unit-of-work';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { ModerationController } from './controllers/moderation.controller';
import { PrismaModerationRepository } from './repositories/prisma/prisma-moderation.repository';
import { moderationRoutes } from './routes/moderation.routes';
import type { IModerationService } from './services/moderation.service';
import { ModerationServiceImpl } from './services/impl/moderation.service.impl';
import { EventEntityMapper, PrismaEventRepository, type IEventRepository } from '../events';

const ERROR_MESSAGES: ErrorMessages = {
  validation: 'La solicitud contiene parámetros de moderación inválidos.',
  serialization: 'Ocurrió un error inesperado al procesar la respuesta de moderación.',
  uniqueConflict: 'El dictamen ya fue registrado previamente.',
  recordNotFound: 'El elemento de moderación solicitado no existe.',
};

export interface ModerationHttpDependencies {
  moderationService: IModerationService;
}

export function moderationHttpModule({ moderationService }: ModerationHttpDependencies): AppModule {
  const controller = new ModerationController(moderationService);

  return {
    prefix: '/api/v1/moderation',
    routes: moderationRoutes(controller),
    errorMessages: ERROR_MESSAGES,
  };
}

export interface ModerationModuleDependencies {
  prisma: PrismaClient;
  eventRepository?: IEventRepository;
  unitOfWork?: IUnitOfWork;
  outboxWriter?: ITransactionalOutboxWriter;
}

export function createModerationModule(deps: ModerationModuleDependencies): AppModule {
  const repository = new PrismaModerationRepository(deps.prisma);
  const eventRepository = deps.eventRepository ?? new PrismaEventRepository(deps.prisma, new EventEntityMapper());
  const service = new ModerationServiceImpl(
    repository,
    eventRepository,
    undefined,
    deps.unitOfWork,
    deps.outboxWriter,
  );
  return moderationHttpModule({ moderationService: service });
}

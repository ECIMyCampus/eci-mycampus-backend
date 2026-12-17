import type { PrismaClient } from '@prisma/client';
import type { ITransactionalOutboxWriter } from '../../shared/application/outbox';
import type { IUnitOfWork } from '../../shared/application/unit-of-work';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { createPrismaUnitOfWork } from '../../shared/persistence/prisma-transaction';
import { createPrismaTransactionalOutboxWriter } from '../../shared/persistence/prisma-transactional-outbox-writer';
import { ModerationController } from './controllers/moderation.controller';
import { PrismaModerationRepository } from './repositories/prisma/prisma-moderation.repository';
import { adminModerationRoutes } from './routes/admin-moderation.routes';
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

export function adminModerationHttpModule({ moderationService }: ModerationHttpDependencies): AppModule {
  const controller = new ModerationController(moderationService);

  return {
    prefix: '/api/v1/admin/moderation',
    routes: adminModerationRoutes(controller),
    errorMessages: ERROR_MESSAGES,
  };
}

export interface ModerationModuleDependencies {
  prisma: PrismaClient;
  eventRepository?: IEventRepository;
  unitOfWork?: IUnitOfWork;
  outboxWriter?: ITransactionalOutboxWriter;
}

function buildModerationService(deps: ModerationModuleDependencies): IModerationService {
  const hasPrismaTx = typeof (deps.prisma as Partial<PrismaClient>)?.$transaction === 'function';
  const unitOfWork = deps.unitOfWork ?? (hasPrismaTx ? createPrismaUnitOfWork(deps.prisma) : undefined);
  const outboxWriter =
    deps.outboxWriter ?? (hasPrismaTx ? createPrismaTransactionalOutboxWriter(deps.prisma) : undefined);
  const repository = new PrismaModerationRepository(deps.prisma);
  const eventRepository = deps.eventRepository ?? new PrismaEventRepository(deps.prisma, new EventEntityMapper());
  return new ModerationServiceImpl(
    repository,
    eventRepository,
    undefined,
    unitOfWork,
    outboxWriter,
  );
}

export function createModerationModule(deps: ModerationModuleDependencies): AppModule {
  return moderationHttpModule({ moderationService: buildModerationService(deps) });
}

export function createAdminModerationModule(deps: ModerationModuleDependencies): AppModule {
  return adminModerationHttpModule({ moderationService: buildModerationService(deps) });
}

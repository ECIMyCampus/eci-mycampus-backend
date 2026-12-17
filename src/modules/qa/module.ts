import type { PrismaClient } from '@prisma/client';
import type { ITransactionalOutboxWriter } from '../../shared/application/outbox';
import type { TextModerationPort } from '../../shared/application/text-moderation';
import type { IUnitOfWork } from '../../shared/application/unit-of-work';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { ResilientTextModerationAdapter } from '../../shared/persistence/moderation/resilient-text-moderation.adapter';
import { createPrismaUnitOfWork } from '../../shared/persistence/prisma-transaction';
import { createPrismaTransactionalOutboxWriter } from '../../shared/persistence/prisma-transactional-outbox-writer';
import type { AppLogger } from '../../shared/utils/logger';
import { QaController } from './controllers/qa.controller';
import { evaluateSpanishColombiaLexicon } from './models/domain/spanish-colombia-lexical-moderator';
import type { IQaRepository } from './repositories/qa.repository';
import { PrismaQaRepository } from './repositories/prisma/prisma-qa.repository';
import { qaRoutes } from './routes/qa.routes';
import type { IQaService } from './services/qa.service';
import { QaServiceImpl } from './services/impl/qa.service.impl';

const ERROR_MESSAGES: ErrorMessages = {
  validation: 'La pregunta o respuesta contiene datos inválidos.',
  serialization: 'Error al serializar las preguntas y respuestas.',
  uniqueConflict: 'La pregunta ya fue registrada.',
  recordNotFound: 'La pregunta o el evento solicitado no existe.',
};

export interface QaHttpDependencies {
  qaService: IQaService;
}

export function qaHttpModule({ qaService }: QaHttpDependencies): AppModule {
  const controller = new QaController(qaService);

  return {
    prefix: '/api/v1/qa',
    routes: qaRoutes(controller),
    errorMessages: ERROR_MESSAGES,
  };
}

export interface QaModuleDependencies {
  prisma?: PrismaClient;
  qaRepository?: IQaRepository;
  unitOfWork?: IUnitOfWork;
  outboxWriter?: ITransactionalOutboxWriter;
  textModerationPort?: TextModerationPort;
  logger?: AppLogger;
}

export function createQaModule(deps: QaModuleDependencies): AppModule {
  const repository =
    deps.qaRepository ??
    (() => {
      if (!deps.prisma) {
        throw new Error('QA module requires either qaRepository or prisma.');
      }
      return new PrismaQaRepository(deps.prisma);
    })();
  const hasPrismaTx = typeof (deps.prisma as Partial<PrismaClient> | undefined)?.$transaction === 'function';
  const unitOfWork = deps.unitOfWork ?? (hasPrismaTx && deps.prisma ? createPrismaUnitOfWork(deps.prisma) : undefined);
  const outboxWriter =
    deps.outboxWriter ?? (hasPrismaTx && deps.prisma ? createPrismaTransactionalOutboxWriter(deps.prisma) : undefined);
  const textModerationPort =
    deps.textModerationPort ??
    new ResilientTextModerationAdapter({
      evaluateLexicalFallback: evaluateSpanishColombiaLexicon,
      logger: deps.logger,
    });
  const service = new QaServiceImpl(repository, undefined, unitOfWork, outboxWriter, textModerationPort);
  return qaHttpModule({ qaService: service });
}

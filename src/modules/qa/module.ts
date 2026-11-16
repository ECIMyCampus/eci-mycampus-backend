import type { PrismaClient } from '@prisma/client';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { QaController } from './controllers/qa.controller';
import { qaRoutes } from './routes/qa.routes';
import type { IQaService } from './services/qa.service';
import { QaServiceImpl } from './services/qa.service';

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
  prisma: PrismaClient;
}

export function createQaModule(deps: QaModuleDependencies): AppModule {
  const service = new QaServiceImpl(deps.prisma);
  return qaHttpModule({ qaService: service });
}

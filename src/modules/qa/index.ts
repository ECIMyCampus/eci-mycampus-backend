export {
  createQaModule,
  qaHttpModule,
  type QaHttpDependencies,
  type QaModuleDependencies,
} from './module';
export type { IQaService, QaViewer } from './services/qa.service';
export { QaServiceImpl } from './services/impl/qa.service.impl';
export type {
  AnswerQaQuestionParams,
  CreateQaQuestionParams,
  IQaRepository,
  QaEventSummary,
  QaQuestionRecord,
  QaQuestionWithEvent,
} from './repositories/qa.repository';
export { PrismaQaRepository } from './repositories/prisma/prisma-qa.repository';
export { QaController } from './controllers/qa.controller';

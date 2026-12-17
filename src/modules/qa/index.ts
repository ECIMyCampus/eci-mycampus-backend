export {
  createQaModule,
  qaHttpModule,
  type QaHttpDependencies,
  type QaModuleDependencies,
} from './module';
export type {
  IQaService,
  ListEventQuestionsOptions,
  QaViewer,
  SetQuestionVisibilityInput,
} from './services/qa.service';
export { QaServiceImpl } from './services/impl/qa.service.impl';
export {
  evaluateSpanishColombiaLexicon,
  type LexicalModerationResult,
} from './models/domain/spanish-colombia-lexical-moderator';
export type {
  AnswerQaQuestionParams,
  CreateQaQuestionParams,
  EditQaAnswerParams,
  IQaRepository,
  QaEventSummary,
  QaQuestionRecord,
  QaQuestionWithEvent,
  QaVisibilityAuditParams,
  SetQaVisibilityParams,
} from './repositories/qa.repository';
export { PrismaQaRepository } from './repositories/prisma/prisma-qa.repository';
export { QaController } from './controllers/qa.controller';

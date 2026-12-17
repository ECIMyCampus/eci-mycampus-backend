export {
  adminModerationHttpModule,
  createAdminModerationModule,
  createModerationModule,
  moderationHttpModule,
  type ModerationModuleDependencies,
  type ModerationHttpDependencies,
} from './module';
export type { IModerationService } from './services/moderation.service';
export { ModerationServiceImpl } from './services/impl/moderation.service.impl';
export type { IModerationRepository } from './repositories/moderation.repository';
export { PrismaModerationRepository } from './repositories/prisma/prisma-moderation.repository';
export { ModerationController } from './controllers/moderation.controller';

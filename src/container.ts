import { READINESS_TIMEOUT_MS, type AppContainer } from './app';
import type { AppConfig } from './config/env';
import { createAnalyticsModule, PrismaAnalyticsRepository } from './modules/analytics';
import { createAuditModule } from './modules/audit';
import { createActorSessionVerifier, createAuthModule } from './modules/auth';
import { createCampusModule } from './modules/campus';
import { createCheckinModule, PrismaCheckinRepository } from './modules/checkin';
import { createEventsModule } from './modules/events';
import { createModerationModule } from './modules/moderation';
import { createNavigationModule } from './modules/navigation';
import {
  createNotificationsModule,
  NotificationsServiceImpl,
  PrismaNotificationRepository,
} from './modules/notifications';
import { createQaModule, PrismaQaRepository } from './modules/qa';
import { createRadarModule } from './modules/radar';
import {
  createRegistrationsModule,
  PrismaRegistrationRepository as PrismaRegistrationsModuleRepository,
  RegistrationsServiceImpl,
} from './modules/registrations';
import { createAdminPermissionsModule, createUsersModule } from './modules/users';
import { checkDatabaseReadiness, createPrismaClient } from './shared/database/prisma';
import type { AppLogger } from './shared/utils/logger';

/**
 * Composition Root: ÚNICO lugar que conecta los módulos con sus implementaciones concretas.
 */
export function buildContainer(config: AppConfig, logger: AppLogger): AppContainer {
  const prisma = createPrismaClient(config);

  const notificationsRepository = new PrismaNotificationRepository(prisma);
  const notificationsService = new NotificationsServiceImpl(notificationsRepository);
  const registrationsRepository = new PrismaRegistrationsModuleRepository(prisma);
  const registrationsService = new RegistrationsServiceImpl(registrationsRepository, notificationsService);
  const checkinRepository = new PrismaCheckinRepository(prisma);
  const qaRepository = new PrismaQaRepository(prisma);
  const analyticsRepository = new PrismaAnalyticsRepository(prisma);

  return {
    modules: [
      createAuthModule(prisma, logger, {
        isProduction: config.nodeEnv === 'production',
        requireEmailVerification: config.requireEmailVerification,
        allowLocalRegistration: config.allowLocalRegistration,
        allowLocalLogin: config.allowLocalLogin,
        dataConsentVersion: config.dataConsentVersion,
        notificationsService,
        microsoft: {
          config: config.microsoft ?? { isConfigured: false, allowedTenants: [] },
          bootstrapAdminEmails: config.bootstrapAdminEmails,
        },
      }),
      createUsersModule(prisma, logger, {
        allowLocalLogin: config.allowLocalLogin,
      }),
      createAdminPermissionsModule(prisma, logger, {
        allowLocalLogin: config.allowLocalLogin,
      }),
      createAuditModule(prisma),
      createCampusModule(prisma),
      createEventsModule({
        prisma,
        logger,
        resendApiKey: config.resendApiKey,
        emailFrom: config.emailFrom,
        publicWebUrl: config.publicWebUrl,
        notificationsService,
        registrationsService,
      }),
      createModerationModule({ prisma }),
      createRadarModule({ prisma }),
      createNotificationsModule({ prisma }),
      createRegistrationsModule({ prisma, notificationsService, registrationsService }),
      createCheckinModule({ checkinRepository, hmacSecret: config.qrHmacSecret ?? '' }),
      createQaModule({ qaRepository }),
      createNavigationModule(),
      createAnalyticsModule({ analyticsRepository }),
    ],
    verifyActorSession: createActorSessionVerifier(prisma),
    checkReadiness: (options) =>
      checkDatabaseReadiness(prisma, options?.timeoutMs ?? READINESS_TIMEOUT_MS, options?.signal),
    dispose: () => prisma.$disconnect(),
  };
}

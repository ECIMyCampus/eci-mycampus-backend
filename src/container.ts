import { READINESS_TIMEOUT_MS, type AppContainer } from './app';
import type { AppConfig } from './config/env';
import {
  createAdminModules,
  PrismaAnalyticsRepository,
  PrismaAuditRepository,
} from './modules/admin';
import { createActorSessionVerifier, createAuthModule } from './modules/auth';
import { createCampusModule, createNavigationModule } from './modules/campus';
import { createCheckinModule, PrismaCheckinRepository } from './modules/checkin';
import { createEventsModule, ICalendarGeneratorService } from './modules/events';
import { createModerationModule } from './modules/moderation';
import {
  createNotificationsModule,
  NotificationsServiceImpl,
  PrismaNotificationRepository,
  PrismaTransactionalOutboxWriter,
} from './modules/notifications';
import { createQaModule, PrismaQaRepository } from './modules/qa';
import { createRadarModule } from './modules/radar';
import {
  createRegistrationsModule,
  PrismaRegistrationRepository as PrismaRegistrationsModuleRepository,
  RegistrationsServiceImpl,
} from './modules/registrations';
import { createAdminPermissionsModule, createUsersModule } from './modules/users';
import { PrismaUnitOfWork } from './shared/database/prisma-unit-of-work';
import { checkDatabaseReadiness, createPrismaClient } from './shared/database/prisma';
import type { AppLogger } from './shared/utils/logger';

/**
 * Composition Root: ÚNICO lugar que conecta los módulos con sus implementaciones concretas.
 */
export function buildContainer(config: AppConfig, logger: AppLogger): AppContainer {
  const prisma = createPrismaClient(config);
  const unitOfWork = new PrismaUnitOfWork(prisma);
  const transactionalOutboxWriter = new PrismaTransactionalOutboxWriter(prisma);

  const notificationsRepository = new PrismaNotificationRepository(prisma);
  const notificationsService = new NotificationsServiceImpl(
    notificationsRepository,
    unitOfWork,
    transactionalOutboxWriter,
  );
  const registrationsRepository = new PrismaRegistrationsModuleRepository(prisma);
  const registrationsService = new RegistrationsServiceImpl(
    registrationsRepository,
    notificationsService,
    undefined,
    unitOfWork,
    transactionalOutboxWriter,
  );
  const checkinRepository = new PrismaCheckinRepository(prisma);
  const qaRepository = new PrismaQaRepository(prisma);
  const analyticsRepository = new PrismaAnalyticsRepository(prisma);
  const auditRepository = new PrismaAuditRepository(prisma);
  const calendarGenerator = new ICalendarGeneratorService();

  return {
    modules: [
      createAuthModule(prisma, logger, {
        isProduction: config.nodeEnv === 'production',
        requireEmailVerification: config.requireEmailVerification,
        allowLocalRegistration: config.allowLocalRegistration,
        allowLocalLogin: config.allowLocalLogin,
        dataConsentVersion: config.dataConsentVersion,
        notificationsService,
        unitOfWork,
        outboxWriter: transactionalOutboxWriter,
        microsoft: {
          config: config.microsoft ?? { isConfigured: false, allowedTenants: [] },
          bootstrapAdminEmails: config.bootstrapAdminEmails,
        },
      }),
      createUsersModule(prisma, logger, {
        allowLocalLogin: config.allowLocalLogin,
        unitOfWork,
        outboxWriter: transactionalOutboxWriter,
        notificationLifecyclePort: transactionalOutboxWriter,
      }),
      createAdminPermissionsModule(prisma, logger, {
        allowLocalLogin: config.allowLocalLogin,
        unitOfWork,
        outboxWriter: transactionalOutboxWriter,
        notificationLifecyclePort: transactionalOutboxWriter,
      }),
      ...createAdminModules({ prisma, analyticsRepository, auditRepository }),
      createCampusModule(prisma),
      createNavigationModule(),
      createEventsModule({
        prisma,
        logger,
        resendApiKey: config.resendApiKey,
        emailFrom: config.emailFrom,
        publicWebUrl: config.publicWebUrl,
        notificationsService,
        registrationsService,
        calendarGenerator,
        unitOfWork,
        outboxWriter: transactionalOutboxWriter,
      }),
      createModerationModule({
        prisma,
        unitOfWork,
        outboxWriter: transactionalOutboxWriter,
      }),
      createRadarModule({ prisma }),
      createNotificationsModule({
        prisma,
        unitOfWork,
        outboxWriter: transactionalOutboxWriter,
      }),
      createRegistrationsModule({
        prisma,
        notificationsService,
        registrationsService,
        unitOfWork,
        outboxWriter: transactionalOutboxWriter,
      }),
      createCheckinModule({ checkinRepository, hmacSecret: config.qrHmacSecret ?? '' }),
      createQaModule({
        qaRepository,
        unitOfWork,
        outboxWriter: transactionalOutboxWriter,
      }),
    ],
    verifyActorSession: createActorSessionVerifier(prisma),
    checkReadiness: (options) =>
      checkDatabaseReadiness(prisma, options?.timeoutMs ?? READINESS_TIMEOUT_MS, options?.signal),
    dispose: () => prisma.$disconnect(),
  };
}

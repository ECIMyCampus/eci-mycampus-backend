import { READINESS_TIMEOUT_MS, type AppContainer } from './app';
import type { AppConfig, OutboxWorkerConfig } from './config/env';
import {
  AuditRetentionService,
  createAdminAnalyticsModule,
  createAdminModules,
  PrismaAnalyticsRepository,
  PrismaAuditRepository,
  PrismaAuditRetentionRepository,
} from './modules/admin';
import {
  AuthTokenCleanupService,
  createActorSessionVerifier,
  createAuthModule,
  PrismaAuthTokenCleanupRepository,
} from './modules/auth';
import {
  createAdminCampusModule,
  createCampusModule,
  createNavigationModule,
} from './modules/campus';
import { createCheckinModule, PrismaCheckinRepository } from './modules/checkin';
import {
  createEventsModule,
  EventEntityMapper,
  EventPeriodicJobsService,
  extractCalendarEmailAddress,
  ICalendarGeneratorService,
  PrismaEventMaintenanceRepository,
} from './modules/events';
import { createAdminModerationModule, createModerationModule } from './modules/moderation';
import {
  ConsoleOutboxEmailSender,
  InProcessWorkerScheduler,
  OutboxProcessorService,
  OutboxRetryPolicy,
  PeriodicJobRunnerService,
  PrismaBackgroundJobLockRepository,
  PrismaNotificationRepository,
  PrismaTransactionalOutboxWriter,
  ResendOutboxEmailSender,
  UnconfiguredProductionEmailSender,
  createNotificationsModule,
  NotificationsServiceImpl,
  generateDefaultOutboxWorkerId,
  type IOutboxEmailSender,
  type PeriodicJobDefinition,
} from './modules/notifications';
import {
  createQaModule,
  evaluateSpanishColombiaLexicon,
  PrismaQaRepository,
} from './modules/qa';
import { createRadarModule } from './modules/radar';
import {
  createRegistrationsModule,
  PrismaRegistrationRepository as PrismaRegistrationsModuleRepository,
  RegistrationsServiceImpl,
} from './modules/registrations';
import {
  adminPermissionsHttpModule,
  createUsersService,
  usersHttpModule,
} from './modules/users';
import type { BlobStoragePort } from './shared/application/blob-storage';
import {
  MAX_TEXT_MODERATION_TIMEOUT_MS,
  type TextModerationPort,
} from './shared/application/text-moderation';
import { PrismaUnitOfWork } from './shared/database/prisma-unit-of-work';
import { checkDatabaseReadiness, createPrismaClient } from './shared/database/prisma';
import { HttpTextModerationAdapter } from './shared/persistence/moderation/http-text-moderation.adapter';
import { ResilientTextModerationAdapter } from './shared/persistence/moderation/resilient-text-moderation.adapter';
import { AzureBlobStorageAdapter } from './shared/persistence/storage/azure-blob-storage.adapter';
import { LocalBlobStorageAdapter } from './shared/persistence/storage/local-blob-storage.adapter';
import { SharpImageProcessor } from './shared/persistence/storage/sharp-image-processor';
import type { AppLogger } from './shared/utils/logger';

const DEFAULT_WORKER_CONFIG: Required<OutboxWorkerConfig> = {
  enabled: false,
  pollIntervalMs: 5_000,
  busyPollDelayMs: 250,
  batchSize: 10,
  concurrency: 4,
  leaseDurationMs: 30_000,
  heartbeatIntervalMs: 10_000,
  sendTimeoutMs: 5_000,
  shutdownDrainTimeoutMs: 10_000,
};

/**
 * Resolves the explicit outbox email sender for the current environment.
 * Production never falls back to console logging or silent ENVIADO transitions.
 */
export function resolveOutboxEmailSender(
  config: Pick<AppConfig, 'nodeEnv' | 'resendApiKey' | 'emailFrom' | 'outboxWorker'>,
  logger: AppLogger,
): IOutboxEmailSender {
  const sendTimeoutMs = config.outboxWorker?.sendTimeoutMs ?? DEFAULT_WORKER_CONFIG.sendTimeoutMs;
  if (config.resendApiKey) {
    return new ResendOutboxEmailSender(config.resendApiKey, config.emailFrom, { sendTimeoutMs, logger });
  }
  if (config.nodeEnv === 'production') {
    logger.error(
      { nodeEnv: config.nodeEnv, outcome: 'missing_production_email_provider' },
      'RESEND_API_KEY is missing in production; outbound EMAIL outbox dispatches will fail explicitly',
    );
    return new UnconfiguredProductionEmailSender();
  }
  return new ConsoleOutboxEmailSender(logger);
}

/**
 * Resolves the active BlobStoragePort adapter from validated configuration.
 */
export function resolveBlobStorage(config: AppConfig, logger: AppLogger): BlobStoragePort {
  const storageConfig = config.storage;
  if (storageConfig?.provider === 'azure') {
    return new AzureBlobStorageAdapter({
      connectionString: storageConfig.azureConnectionString,
      accountUrl: storageConfig.azureAccountUrl,
      postersContainer: storageConfig.postersContainer,
      avatarsContainer: storageConfig.avatarsContainer,
      publicBaseUrl: storageConfig.publicBaseUrl,
      timeoutMs: storageConfig.timeoutMs,
      logger,
    });
  }

  return new LocalBlobStorageAdapter({
    baseDir: storageConfig?.localDir ?? './storage/media',
    publicBaseUrl: storageConfig?.publicBaseUrl,
  });
}

/**
 * Resolves the external Q&A text moderation port with hard timeout <= 2s, Circuit Breaker,
 * PII sanitization, and automatic es-CO lexical fallback (`D-52`, `MC-QA-RF-01`).
 */
export function resolveTextModerationPort(config: AppConfig, logger: AppLogger): TextModerationPort {
  const moderationConfig = config.textModeration;
  const timeoutMs = Math.min(
    moderationConfig?.timeoutMs ?? MAX_TEXT_MODERATION_TIMEOUT_MS,
    MAX_TEXT_MODERATION_TIMEOUT_MS,
  );
  const externalProvider = moderationConfig?.apiUrl
    ? new HttpTextModerationAdapter({
        endpointUrl: moderationConfig.apiUrl,
        apiKey: moderationConfig.apiKey,
        timeoutMs,
      })
    : undefined;

  if (!externalProvider) {
    logger.warn(
      { outcome: 'lexical_only_qa_moderation_mode' },
      'TEXT_MODERATION_API_URL is not configured; using es-CO lexical text moderation until external provider provisioning (BE-07)',
    );
  }

  return new ResilientTextModerationAdapter({
    externalProvider,
    evaluateLexicalFallback: evaluateSpanishColombiaLexicon,
    timeoutMs,
    circuitBreakerOptions: {
      failureThreshold: moderationConfig?.circuitBreakerFailureThreshold ?? 3,
      resetTimeoutMs: moderationConfig?.circuitBreakerResetTimeoutMs ?? 30_000,
      halfOpenSuccessThreshold: moderationConfig?.circuitBreakerHalfOpenSuccesses ?? 2,
    },
    logger,
  });
}

/**
 * Composition Root: ÚNICO lugar que conecta los módulos con sus implementaciones concretas.
 */
export function buildContainer(config: AppConfig, logger: AppLogger): AppContainer {
  const prisma = createPrismaClient(config);
  const unitOfWork = new PrismaUnitOfWork(prisma);
  const transactionalOutboxWriter = new PrismaTransactionalOutboxWriter(prisma);
  const workerConfig = config.outboxWorker ?? {
    ...DEFAULT_WORKER_CONFIG,
    enabled: config.nodeEnv !== 'test',
  };
  const workerId = generateDefaultOutboxWorkerId();

  const notificationsRepository = new PrismaNotificationRepository(prisma, {
    leaseDurationMs: workerConfig.leaseDurationMs,
    workerId,
  });
  const notificationsService = new NotificationsServiceImpl(
    notificationsRepository,
    unitOfWork,
    transactionalOutboxWriter,
  );
  const outboxEmailSender = resolveOutboxEmailSender(config, logger);
  const outboxProcessor = new OutboxProcessorService(notificationsRepository, outboxEmailSender, {
    workerId,
    concurrency: workerConfig.concurrency,
    heartbeatIntervalMs: workerConfig.heartbeatIntervalMs,
    sendTimeoutMs: workerConfig.sendTimeoutMs,
    retryPolicy: new OutboxRetryPolicy(),
    logger,
  });
  const backgroundJobLockRepository = new PrismaBackgroundJobLockRepository(prisma);
  const eventMaintenanceRepository = new PrismaEventMaintenanceRepository(
    prisma,
    new EventEntityMapper(),
  );
  const eventPeriodicJobsService = new EventPeriodicJobsService(
    eventMaintenanceRepository,
    unitOfWork,
    transactionalOutboxWriter,
    { logger },
  );
  const auditRetentionRepository = new PrismaAuditRetentionRepository(prisma);
  const auditRetentionService = new AuditRetentionService(auditRetentionRepository, { logger });
  const authTokenCleanupRepository = new PrismaAuthTokenCleanupRepository(prisma);
  const authTokenCleanupService = new AuthTokenCleanupService(authTokenCleanupRepository, { logger });
  const imageProcessor = new SharpImageProcessor();
  const blobStorage = resolveBlobStorage(config, logger);
  const usersService = createUsersService(prisma, logger, {
    allowLocalLogin: config.allowLocalLogin,
    unitOfWork,
    outboxWriter: transactionalOutboxWriter,
    notificationLifecyclePort: transactionalOutboxWriter,
    imageProcessor,
    blobStorage,
  });

  const periodicJobs: PeriodicJobDefinition[] = [
    {
      jobName: 'EVENT_REMINDER_1H',
      intervalMs: 60_000,
      leaseDurationMs: 60_000,
      async run(context) {
        const result = await eventPeriodicJobsService.dispatchUpcomingEventReminders(context);
        return {
          processedCount: result.claimedCount,
          completed: result.completed,
          ...(result.interruptedReason ? { interruptedReason: result.interruptedReason } : {}),
          details: { ...result },
        };
      },
    },
    {
      jobName: 'AUTO_ARCHIVE_EVENTS',
      intervalMs: 15 * 60_000,
      leaseDurationMs: 60_000,
      async run(context) {
        const result = await eventPeriodicJobsService.archiveExpiredPublishedEvents(context);
        return {
          processedCount: result.archivedCount,
          completed: result.completed,
          ...(result.interruptedReason ? { interruptedReason: result.interruptedReason } : {}),
          details: { ...result },
        };
      },
    },
    {
      jobName: 'PURGE_AUDIT_LOGS',
      intervalMs: 60 * 60_000,
      leaseDurationMs: 60_000,
      async run(context) {
        const result = await auditRetentionService.purgeExpiredAuditLogs(context);
        return {
          processedCount: result.deletedCount,
          completed: result.completed,
          ...(result.interruptedReason ? { interruptedReason: result.interruptedReason } : {}),
          details: { ...result },
        };
      },
    },
    {
      jobName: 'CLEANUP_EXPIRED_TOKENS',
      intervalMs: 60 * 60_000,
      leaseDurationMs: 60_000,
      async run(context) {
        const result = await authTokenCleanupService.cleanupExpiredTokens(context);
        return {
          processedCount: result.totalCleanedCount,
          completed: result.completed,
          ...(result.interruptedReason ? { interruptedReason: result.interruptedReason } : {}),
          details: { ...result },
        };
      },
    },
    {
      jobName: 'RECONCILE_MEDIA_CLEANUPS',
      intervalMs: 5 * 60_000,
      leaseDurationMs: 60_000,
      async run(context) {
        const result = await usersService.reconcilePendingMediaCleanups(20, {
          signal: context.signal,
          stopSignal: context.stopSignal,
          renewLease: context.renewLease,
          leaseDurationMs: 60_000,
        });
        logger.info(
          {
            jobName: 'RECONCILE_MEDIA_CLEANUPS',
            workerId: context.workerId,
            scannedCount: result.scannedCount,
            cleanedCount: result.cleanedCount,
            remainingFailedCount: result.remainingFailedCount,
            completed: result.completed,
            ...(result.interruptedReason ? { interruptedReason: result.interruptedReason } : {}),
          },
          'Completed media blob cleanup reconciliation cycle',
        );
        return {
          processedCount: result.cleanedCount,
          completed: result.completed,
          ...(result.interruptedReason ? { interruptedReason: result.interruptedReason } : {}),
          details: { ...result },
        };
      },
    },
  ];

  const periodicJobRunner = new PeriodicJobRunnerService(backgroundJobLockRepository, periodicJobs, {
    workerId,
    logger,
  });

  const backgroundWorker = workerConfig.enabled
    ? new InProcessWorkerScheduler(outboxProcessor, {
        pollIntervalMs: workerConfig.pollIntervalMs,
        busyPollDelayMs: workerConfig.busyPollDelayMs,
        batchSize: workerConfig.batchSize,
        concurrency: workerConfig.concurrency,
        shutdownDrainTimeoutMs: workerConfig.shutdownDrainTimeoutMs,
        periodicJobRunner,
        logger,
      })
    : undefined;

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
  const calendarGenerator = new ICalendarGeneratorService({
    defaultAddress: config.campusAddress,
    defaultOrganizerEmail: extractCalendarEmailAddress(config.emailFrom),
    publicWebUrl: config.publicWebUrl,
  });
  const textModerationPort = resolveTextModerationPort(config, logger);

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
      usersHttpModule({ usersService }),
      adminPermissionsHttpModule({ usersService }),
      ...createAdminModules({ prisma, analyticsRepository, auditRepository }),
      createAdminAnalyticsModule({ prisma, analyticsRepository }),
      createCampusModule(prisma, unitOfWork),
      createAdminCampusModule(prisma, unitOfWork),
      createNavigationModule(prisma),
      createEventsModule({
        prisma,
        logger,
        resendApiKey: config.resendApiKey,
        emailFrom: config.emailFrom,
        campusAddress: config.campusAddress,
        publicWebUrl: config.publicWebUrl,
        notificationsService,
        registrationsService,
        calendarGenerator,
        unitOfWork,
        outboxWriter: transactionalOutboxWriter,
        imageProcessor,
        blobStorage,
      }),
      createModerationModule({
        prisma,
        unitOfWork,
        outboxWriter: transactionalOutboxWriter,
      }),
      createAdminModerationModule({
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
        textModerationPort,
        logger,
      }),
    ],
    verifyActorSession: createActorSessionVerifier(prisma),
    checkReadiness: (options) =>
      checkDatabaseReadiness(prisma, options?.timeoutMs ?? READINESS_TIMEOUT_MS, options?.signal),
    backgroundWorker,
    dispose: () => prisma.$disconnect(),
  };
}

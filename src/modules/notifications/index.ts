export {
  createNotificationsModule,
  notificationsHttpModule,
  type NotificationsHttpDependencies,
  type NotificationsModuleDependencies,
} from './module';
export type { INotificationsService, EnqueueNotificationParams } from './services/notifications.service';
export { NotificationsServiceImpl } from './services/impl/notifications.service.impl';
export {
  OutboxProcessorService,
  type IOutboxEmailSender,
  type OutboxCycleResult,
  type OutboxProcessorOptions,
  type OutboxSendContext,
} from './services/outbox-processor.service';
export {
  OUTBOX_BASE_BACKOFF_MS,
  OUTBOX_MAX_BACKOFF_MS,
  OUTBOX_MAX_JITTER_MS,
  OutboxDeliveryError,
  OutboxRetryPolicy,
  classifyDeliveryFailure,
  sanitizeOutboxErrorMessage,
  type DeliveryFailureClassification,
  type EvaluateFailureParams,
  type FailureEvaluationResult,
  type OutboxDeliveryErrorOptions,
  type OutboxRetryPolicyOptions,
} from './services/outbox-retry-policy';
export {
  InProcessWorkerScheduler,
  type InProcessWorkerSchedulerOptions,
} from './worker/in-process-worker.scheduler';
export {
  DEFAULT_RESEND_TIMEOUT_MS,
  RESEND_IDEMPOTENCY_TTL_MS,
  RESEND_MAX_IDEMPOTENCY_KEY_LENGTH,
  ResendOutboxEmailSender,
  isWithinResendIdempotencyTtl,
  normalizeProviderIdempotencyKey,
  sanitizeEmailHtml,
  type ResendDispatchContext,
  type ResendEmailsClient,
  type ResendHtmlEmailInput,
  type ResendOutboxEmailSenderOptions,
  type ResendSendPayload,
  type ResendSendRequestOptions,
  type ResendSendResult,
} from './adapters/resend-outbox-email.sender';
export {
  ConsoleOutboxEmailSender,
  UnconfiguredProductionEmailSender,
} from './adapters/console-outbox-email.sender';
export {
  DEFAULT_OUTBOX_LEASE_MS,
  type INotificationRepository,
  type MarkOutboxFailedOptions,
  type OutboxMessage,
  type RecoverExpiredLeasesOptions,
  type RecoveredOutboxLease,
} from './repositories/notification.repository';
export {
  PrismaNotificationRepository,
  generateDefaultOutboxWorkerId,
  type PrismaNotificationRepositoryOptions,
} from './repositories/prisma/prisma-notification.repository';
export { PrismaTransactionalOutboxWriter } from './repositories/prisma/prisma-transactional-outbox.writer';
export {
  type AcquiredBackgroundJobLock,
  type AcquireBackgroundJobLockParams,
  type IBackgroundJobLockRepository,
  type ReleaseBackgroundJobLockParams,
  type RenewBackgroundJobLockParams,
} from './repositories/background-job-lock.repository';
export {
  PrismaBackgroundJobLockRepository,
  type PrismaBackgroundJobLockRepositoryOptions,
} from './repositories/prisma/prisma-background-job-lock.repository';
export {
  PeriodicJobRunnerService,
  type PeriodicJobCycleSummary,
  type PeriodicJobDefinition,
  type PeriodicJobExecutionEntry,
  type PeriodicJobInterruptionReason,
  type PeriodicJobResult,
  type PeriodicJobRunContext,
  type PeriodicJobRunnerOptions,
} from './services/periodic-job-runner.service';
export { NotificationsController } from './controllers/notifications.controller';

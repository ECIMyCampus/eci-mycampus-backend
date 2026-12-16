export {
  createNotificationsModule,
  notificationsHttpModule,
  type NotificationsHttpDependencies,
  type NotificationsModuleDependencies,
} from './module';
export type { INotificationsService, EnqueueNotificationParams } from './services/notifications.service';
export { NotificationsServiceImpl } from './services/impl/notifications.service.impl';
export { OutboxProcessorService, type IOutboxEmailSender } from './services/outbox-processor.service';
export {
  DEFAULT_OUTBOX_LEASE_MS,
  type INotificationRepository,
  type OutboxMessage,
} from './repositories/notification.repository';
export {
  PrismaNotificationRepository,
  type PrismaNotificationRepositoryOptions,
} from './repositories/prisma/prisma-notification.repository';
export { PrismaTransactionalOutboxWriter } from './repositories/prisma/prisma-transactional-outbox.writer';
export { NotificationsController } from './controllers/notifications.controller';

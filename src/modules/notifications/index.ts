export {
  createNotificationsModule,
  notificationsHttpModule,
  type NotificationsHttpDependencies,
  type NotificationsModuleDependencies,
} from './module';
export type { INotificationsService, EnqueueNotificationParams } from './services/notifications.service';
export { NotificationsServiceImpl } from './services/impl/notifications.service.impl';
export { OutboxProcessorService, type IOutboxEmailSender } from './services/outbox-processor.service';
export type { INotificationRepository, OutboxMessage } from './repositories/notification.repository';
export { PrismaNotificationRepository } from './repositories/prisma/prisma-notification.repository';
export { NotificationsController } from './controllers/notifications.controller';

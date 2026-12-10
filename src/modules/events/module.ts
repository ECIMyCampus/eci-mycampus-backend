import type { PrismaClient } from '@prisma/client';
import { DEFAULT_ERROR_MESSAGES } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import type { AppLogger } from '../../shared/utils/logger';
import type { INotificationsService } from '../notifications';
import {
  type IRegistrationsService,
  PrismaRegistrationRepository as PrismaUnifiedRegistrationRepository,
  RegistrationsServiceImpl,
} from '../registrations';
import type { ICalendarGenerator } from './adapters/calendar-generator';
import type { IEmailAdapter } from './adapters/email.adapter';
import { ConsoleEmailAdapter } from './adapters/impl/console-email.adapter';
import { ICalendarGeneratorService } from './adapters/impl/ical-generator.adapter';
import { ResendEmailAdapter } from './adapters/impl/resend-email.adapter';
import { EventsController } from './controllers/events.controller';
import { OrganizerEventsController } from './controllers/organizer-events.controller';
import { InMemoryDomainEventPublisher } from './listeners/domain-event-publisher';
import { EventNotificationListener } from './listeners/event-notification.listener';
import { EventEntityMapper } from './mappers/event-entity.mapper';
import { EventMapper } from './mappers/event.mapper';
import { PrismaEventReportRepository } from './repositories/prisma/prisma-event-report.repository';
import { PrismaEventRepository } from './repositories/prisma/prisma-event.repository';
import { PrismaRegistrationRepository } from './repositories/prisma/prisma-registration.repository';
import { eventsRoutes } from './routes/events.routes';
import type { IEventsService } from './services/events.service';
import { EventsServiceImpl } from './services/impl/events.service.impl';
import { EmailNotificationStrategy, LogNotificationStrategy } from './services/notification/notification.strategies';
import { NotificationStrategyFactory } from './services/notification/notification-strategy.factory';
import { EventValidatorImpl } from './validators/impl/event.validator.impl';
import { EventConflictServiceImpl } from './services/impl/event-conflict.service.impl';
import { ImageUploadServiceImpl } from './services/impl/image-upload.service.impl';

/** Publica la API HTTP del módulo a partir de su servicio (las pruebas inyectan dobles). */
export function eventsHttpModule(
  eventsService: IEventsService,
  publicWebUrl?: string,
  calendarGenerator: ICalendarGenerator = new ICalendarGeneratorService(),
): AppModule {
  const mapper = new EventMapper();
  const controller = new EventsController(eventsService, mapper, calendarGenerator, publicWebUrl);
  const organizerController = new OrganizerEventsController(eventsService, mapper);
  return {
    prefix: '/api/v1/events',
    routes: eventsRoutes(controller, organizerController),
    errorMessages: DEFAULT_ERROR_MESSAGES,
  };
}

export interface EventsModuleDependencies {
  prisma: PrismaClient;
  logger: AppLogger;
  resendApiKey?: string;
  emailFrom: string;
  publicWebUrl?: string;
  notificationsService?: INotificationsService;
  registrationsService?: IRegistrationsService;
  calendarGenerator?: ICalendarGenerator;
}

/** Conecta el módulo con sus implementaciones reales. */
export function createEventsModule({
  prisma,
  logger,
  resendApiKey,
  emailFrom,
  publicWebUrl,
  notificationsService,
  registrationsService,
  calendarGenerator,
}: EventsModuleDependencies): AppModule {
  const entityMapper = new EventEntityMapper();

  const eventRepository = new PrismaEventRepository(prisma, entityMapper);
  const registrationRepository = new PrismaRegistrationRepository(prisma, entityMapper);
  const reportRepository = new PrismaEventReportRepository(prisma, entityMapper);
  const unifiedRegistrationsService =
    registrationsService ??
    new RegistrationsServiceImpl(new PrismaUnifiedRegistrationRepository(prisma), notificationsService);

  const emailAdapter: IEmailAdapter = resendApiKey
    ? new ResendEmailAdapter(resendApiKey, emailFrom)
    : new ConsoleEmailAdapter(logger);

  const notificationFactory = new NotificationStrategyFactory([
    new EmailNotificationStrategy(emailAdapter),
    new LogNotificationStrategy(logger),
  ]);

  const publisher = new InMemoryDomainEventPublisher(logger);
  // Registration notifications are exclusively owned by RegistrationsServiceImpl's transactional outbox.
  publisher.subscribe(
    new EventNotificationListener(notificationFactory, {
      ignoredEventTypes: ['REGISTRATION_CONFIRMED'],
    }).handle,
  );

  const conflictService = new EventConflictServiceImpl(eventRepository);
  const imageUploadService = new ImageUploadServiceImpl();

  return eventsHttpModule(
    new EventsServiceImpl(
      eventRepository,
      registrationRepository,
      reportRepository,
      new EventValidatorImpl(reportRepository),
      publisher,
      conflictService,
      imageUploadService,
      undefined,
      notificationsService,
      eventRepository,
      unifiedRegistrationsService,
    ),
    publicWebUrl,
    calendarGenerator,
  );
}

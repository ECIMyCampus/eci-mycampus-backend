import type { PrismaClient } from '@prisma/client';
import type { BlobStoragePort } from '../../shared/application/blob-storage';
import type { ImageProcessorPort } from '../../shared/application/image-processor';
import type { ITransactionalOutboxWriter } from '../../shared/application/outbox';
import type { IUnitOfWork } from '../../shared/application/unit-of-work';
import { DEFAULT_ERROR_MESSAGES } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { createPrismaUnitOfWork } from '../../shared/persistence/prisma-transaction';
import type { AppLogger } from '../../shared/utils/logger';
import { PrismaTransactionalOutboxWriter, type INotificationsService } from '../notifications';
import {
  type IRegistrationsService,
  PrismaRegistrationRepository as PrismaUnifiedRegistrationRepository,
  RegistrationsServiceImpl,
} from '../registrations';
import type { ICalendarGenerator } from './adapters/calendar-generator';
import { ICalendarGeneratorService } from './adapters/impl/ical-generator.adapter';
import { EventsController } from './controllers/events.controller';
import { OrganizerEventsController } from './controllers/organizer-events.controller';
import type { IDomainEventPublisher } from './listeners/domain-event-publisher';
import { EventEntityMapper } from './mappers/event-entity.mapper';
import { EventMapper } from './mappers/event.mapper';
import { PrismaEventReportRepository } from './repositories/prisma/prisma-event-report.repository';
import { PrismaEventRepository } from './repositories/prisma/prisma-event.repository';
import { PrismaRegistrationRepository } from './repositories/prisma/prisma-registration.repository';
import { eventsRoutes } from './routes/events.routes';
import type { IEventsService } from './services/events.service';
import { EventsServiceImpl } from './services/impl/events.service.impl';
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
  campusAddress?: string;
  notificationsService?: INotificationsService;
  registrationsService?: IRegistrationsService;
  calendarGenerator?: ICalendarGenerator;
  unitOfWork?: IUnitOfWork;
  outboxWriter?: ITransactionalOutboxWriter;
  imageProcessor?: ImageProcessorPort;
  blobStorage?: BlobStoragePort;
}

/** Conecta el módulo con sus implementaciones reales. */
export function createEventsModule({
  prisma,
  emailFrom,
  publicWebUrl,
  campusAddress,
  notificationsService,
  registrationsService,
  calendarGenerator,
  unitOfWork,
  outboxWriter,
  imageProcessor,
  blobStorage,
}: EventsModuleDependencies): AppModule {
  const bracketEmailMatch = /<([^<>@\s]+@[^<>@\s]+)>/.exec(emailFrom ?? '');
  const fallbackOrganizerEmail = bracketEmailMatch
    ? bracketEmailMatch[1]
    : /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test((emailFrom ?? '').trim())
      ? emailFrom.trim()
      : undefined;
  const resolvedCalendarGenerator =
    calendarGenerator ??
    new ICalendarGeneratorService({
      defaultAddress: campusAddress,
      defaultOrganizerEmail: fallbackOrganizerEmail,
      publicWebUrl,
    });
  const entityMapper = new EventEntityMapper();
  const hasPrismaTx = typeof (prisma as Partial<PrismaClient>)?.$transaction === 'function';
  const resolvedUnitOfWork = unitOfWork ?? (hasPrismaTx ? createPrismaUnitOfWork(prisma) : undefined);
  const resolvedOutboxWriter =
    outboxWriter ?? (hasPrismaTx ? new PrismaTransactionalOutboxWriter(prisma) : undefined);

  const eventRepository = new PrismaEventRepository(prisma, entityMapper);
  const registrationRepository = new PrismaRegistrationRepository(prisma, entityMapper);
  const reportRepository = new PrismaEventReportRepository(prisma, entityMapper);
  const unifiedRegistrationsService =
    registrationsService ??
    new RegistrationsServiceImpl(
      new PrismaUnifiedRegistrationRepository(prisma),
      notificationsService,
      undefined,
      resolvedUnitOfWork,
      resolvedOutboxWriter,
    );

  // Persistent domain notifications run strictly inside IUnitOfWork + NotificationOutbox (no setImmediate).
  const noopPublisher: IDomainEventPublisher = { publish: () => undefined };

  const conflictService = new EventConflictServiceImpl(eventRepository);
  const imageUploadService = new ImageUploadServiceImpl({ imageProcessor, blobStorage });

  return eventsHttpModule(
    new EventsServiceImpl(
      eventRepository,
      registrationRepository,
      reportRepository,
      new EventValidatorImpl(reportRepository),
      noopPublisher,
      conflictService,
      imageUploadService,
      undefined,
      notificationsService,
      eventRepository,
      unifiedRegistrationsService,
      resolvedUnitOfWork,
      resolvedOutboxWriter,
    ),
    publicWebUrl,
    resolvedCalendarGenerator,
  );
}

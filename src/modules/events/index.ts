/** Single public entrypoint of the `events` module. */
export {
  createEventsModule,
  eventsHttpModule,
  type EventsModuleDependencies,
} from './module';
export type { ICalendarEventData, ICalendarGenerator } from './adapters/calendar-generator';
export {
  extractCalendarEmailAddress,
  foldIcalLine,
  ICalendarGeneratorService,
  type ICalendarGeneratorOptions,
} from './adapters/impl/ical-generator.adapter';
export type {
  EventCreateOptions,
  EventTransitionOptions,
  EventUpdateOptions,
  IEventRepository,
} from './repositories/event.repository';
export { PrismaEventRepository } from './repositories/prisma/prisma-event.repository';
export {
  findPublishedSpaceConflictTx,
  lockEventRowTx,
  lockEventSpaceTx,
  normalizeEventSpaceLocation,
} from './repositories/prisma/event-space-conflict';
export { EventEntityMapper } from './mappers/event-entity.mapper';
export type {
  ArchiveExpiredEventsResult,
  DueReminderCandidate,
  IEventMaintenanceRepository,
} from './repositories/event-maintenance.repository';
export { PrismaEventMaintenanceRepository } from './repositories/prisma/prisma-event-maintenance.repository';
export {
  DEFAULT_ARCHIVE_BATCH_SIZE,
  DEFAULT_MAX_BATCHES_PER_TICK,
  DEFAULT_REMINDER_BATCH_SIZE,
  EVENT_REMINDER_1H_WINDOW_MS,
  EventPeriodicJobsService,
  type ArchiveExpiredEventsSummary,
  type DispatchRemindersSummary,
  type EventPeriodicJobsOptions,
} from './services/impl/event-periodic-jobs.service';



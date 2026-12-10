/** Única API pública del módulo events. */
export {
  createEventsModule,
  eventsHttpModule,
  type EventsModuleDependencies,
} from './module';
export type { ICalendarEventData, ICalendarGenerator } from './adapters/calendar-generator';
export { ICalendarGeneratorService } from './adapters/impl/ical-generator.adapter';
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



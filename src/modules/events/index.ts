/** Única API pública del módulo events. */
export { createEventsModule, type EventsModuleDependencies } from './module';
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



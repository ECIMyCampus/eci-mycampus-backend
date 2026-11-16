/** Única API pública del módulo events. */
export { createEventsModule, type EventsModuleDependencies } from './module';
export type { IEventRepository } from './repositories/event.repository';
export { PrismaEventRepository } from './repositories/prisma/prisma-event.repository';
export { EventEntityMapper } from './mappers/event-entity.mapper';



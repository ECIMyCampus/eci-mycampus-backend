export {
  createRegistrationsModule,
  registrationsHttpModule,
  type RegistrationsHttpDependencies,
  type RegistrationsModuleDependencies,
} from './module';
export type { IRegistrationsService } from './services/registrations.service';
export { RegistrationsServiceImpl } from './services/impl/registrations.service.impl';
export type { IRegistrationRepository, EventRegistrationDetails } from './repositories/registration.repository';
export { PrismaRegistrationRepository } from './repositories/prisma/prisma-registration.repository';
export { RegistrationsController } from './controllers/registrations.controller';

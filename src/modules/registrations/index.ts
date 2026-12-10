export {
  createRegistrationsModule,
  registrationsHttpModule,
  type RegistrationsHttpDependencies,
  type RegistrationsModuleDependencies,
} from './module';
export type { IRegistrationsService, ReservationActor } from './services/registrations.service';
export { RegistrationsServiceImpl } from './services/impl/registrations.service.impl';
export type {
  CancelRegistrationOutcome,
  CancelRegistrationRepoParams,
  EventRegistrationDetails,
  IRegistrationRepository,
  ReserveSeatRepoParams,
} from './repositories/registration.repository';
export type { RegistrationResponseDTO } from './models/dto/response/registration.response.dto';
export { PrismaRegistrationRepository } from './repositories/prisma/prisma-registration.repository';
export { RegistrationsController } from './controllers/registrations.controller';

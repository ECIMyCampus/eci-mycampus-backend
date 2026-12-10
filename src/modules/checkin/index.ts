export {
  createCheckinModule,
  checkinHttpModule,
  type CheckinHttpDependencies,
  type CheckinModuleDependencies,
} from './module';
export type { CheckinActor, ICheckinService } from './services/checkin.service';
export { CheckinServiceImpl } from './services/impl/checkin.service.impl';
export type {
  CheckinEventDetails,
  CheckinRegistrationWithEvent,
  ICheckinRepository,
  MarkCheckinAttendanceParams,
} from './repositories/checkin.repository';
export { PrismaCheckinRepository } from './repositories/prisma/prisma-checkin.repository';
export { CheckinController } from './controllers/checkin.controller';

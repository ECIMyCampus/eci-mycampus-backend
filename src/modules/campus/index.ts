/** API pública del módulo campus para el resto del monolito. */
export { createCampusModule, campusHttpModule } from './module';
export {
  Building,
  CampusPlace,
  CampusService,
  CAMPUS_PLACE_TYPES,
  CAMPUS_SERVICE_TYPES,
  type CampusPlaceType,
  type CampusServiceType,
} from './models/domain/building';
export { Faculty } from './models/domain/faculty';
export { SportsFacility } from './models/domain/sports';
export { AcademicProgram } from './models/domain/program';
export type { CampusActorRef, CampusAdminActor, ICampusService } from './services/campus.service';
export type { ICampusRepository } from './repositories/campus.repository';

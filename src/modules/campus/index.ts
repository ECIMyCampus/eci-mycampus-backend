/** Public entrypoint of the `campus` module for the rest of the monolith. */
export {
  adminCampusHttpModule,
  createAdminCampusModule,
  createCampusModule,
  campusHttpModule,
  createNavigationModule,
  navigationHttpModule,
  type NavigationHttpDependencies,
} from './module';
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
export type { CampusAdminActor, ICampusService } from './services/campus.service';
export type { ICampusRepository } from './repositories/campus.repository';
export type {
  INavigationRepository,
  NavigationEdgeRecord,
  NavigationGraphData,
  NavigationNodeRecord,
} from './repositories/navigation.repository';
export { PrismaNavigationRepository } from './repositories/prisma/prisma-navigation.repository';
export { NavigationServiceImpl, type INavigationService } from './services/navigation.service';
export { NavigationController } from './controllers/navigation.controller';

import type { Actor } from '../../../shared/security/identity';
import type { Building, CampusPlace, CampusService } from '../models/domain/building';
import type { Faculty } from '../models/domain/faculty';
import type { SportsFacility } from '../models/domain/sports';
import type { AcademicProgram } from '../models/domain/program';
import type { PlacesFilter, ProgramsFilter, ServicesFilter } from '../repositories/campus.repository';
import type {
  CreateBuildingDTO,
  UpdateBuildingDTO,
  CreatePlaceDTO,
  UpdatePlaceDTO,
  CreateServiceDTO,
  UpdateServiceDTO,
} from '../models/dto/request/admin-campus.request.dto';

export type CampusAdminActor = Pick<Actor, 'id' | 'permissions'>;
export type CampusActorRef = string | CampusAdminActor;

export interface ICampusService {
  // Consultas públicas (Catálogo del Campus)
  getBuildings(): Promise<Building[]>;
  getBuildingById(identifier: string): Promise<Building>;
  getPlaces(filter?: PlacesFilter): Promise<CampusPlace[]>;
  getServices(filter?: ServicesFilter): Promise<CampusService[]>;
  getFaculties(): Promise<Faculty[]>;
  getSportsFacilities(): Promise<SportsFacility[]>;
  getPrograms(filter?: ProgramsFilter): Promise<AcademicProgram[]>;

  // Gestión Administrativa (Gobernanza y RN-013, RN-020)
  createBuilding(dto: CreateBuildingDTO, actorOrId: CampusActorRef, ipAddress: string): Promise<Building>;
  updateBuilding(id: string, dto: UpdateBuildingDTO, actorOrId: CampusActorRef, ipAddress: string): Promise<Building>;
  setBuildingStatus(id: string, isActive: boolean, actorOrId: CampusActorRef, ipAddress: string, reason?: string): Promise<Building>;

  createPlace(dto: CreatePlaceDTO, actorOrId: CampusActorRef, ipAddress: string): Promise<CampusPlace>;
  updatePlace(id: string, dto: UpdatePlaceDTO, actorOrId: CampusActorRef, ipAddress: string): Promise<CampusPlace>;
  setPlaceStatus(id: string, isActive: boolean, actorOrId: CampusActorRef, ipAddress: string): Promise<CampusPlace>;

  createService(dto: CreateServiceDTO, actorOrId: CampusActorRef, ipAddress: string): Promise<CampusService>;
  updateService(id: string, dto: UpdateServiceDTO, actorOrId: CampusActorRef, ipAddress: string): Promise<CampusService>;
  deleteService(id: string, actorOrId: CampusActorRef, ipAddress: string): Promise<void>;
}

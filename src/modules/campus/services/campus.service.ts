import type { AuthorizedActor } from '../../../shared/security/identity';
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
  CreateSportsFacilityDTO,
  UpdateSportsFacilityDTO,
} from '../models/dto/request/admin-campus.request.dto';

export type CampusAdminActor = AuthorizedActor;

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
  createBuilding(dto: CreateBuildingDTO, actor: CampusAdminActor, ipAddress: string): Promise<Building>;
  updateBuilding(id: string, dto: UpdateBuildingDTO, actor: CampusAdminActor, ipAddress: string): Promise<Building>;
  setBuildingStatus(id: string, isActive: boolean, actor: CampusAdminActor, ipAddress: string, reason?: string): Promise<Building>;

  createPlace(dto: CreatePlaceDTO, actor: CampusAdminActor, ipAddress: string): Promise<CampusPlace>;
  updatePlace(id: string, dto: UpdatePlaceDTO, actor: CampusAdminActor, ipAddress: string): Promise<CampusPlace>;
  setPlaceStatus(id: string, isActive: boolean, actor: CampusAdminActor, ipAddress: string): Promise<CampusPlace>;

  createService(dto: CreateServiceDTO, actor: CampusAdminActor, ipAddress: string): Promise<CampusService>;
  updateService(id: string, dto: UpdateServiceDTO, actor: CampusAdminActor, ipAddress: string): Promise<CampusService>;
  deleteService(id: string, actor: CampusAdminActor, ipAddress: string): Promise<void>;

  createSportsFacility(dto: CreateSportsFacilityDTO, actor: CampusAdminActor, ipAddress: string): Promise<SportsFacility>;
  updateSportsFacility(id: string, dto: UpdateSportsFacilityDTO, actor: CampusAdminActor, ipAddress: string): Promise<SportsFacility>;
}

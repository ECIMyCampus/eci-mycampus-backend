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
  createBuilding(dto: CreateBuildingDTO, actorId: string, ipAddress: string): Promise<Building>;
  updateBuilding(id: string, dto: UpdateBuildingDTO, actorId: string, ipAddress: string): Promise<Building>;
  setBuildingStatus(id: string, isActive: boolean, actorId: string, ipAddress: string, reason?: string): Promise<Building>;

  createPlace(dto: CreatePlaceDTO, actorId: string, ipAddress: string): Promise<CampusPlace>;
  updatePlace(id: string, dto: UpdatePlaceDTO, actorId: string, ipAddress: string): Promise<CampusPlace>;
  setPlaceStatus(id: string, isActive: boolean, actorId: string, ipAddress: string): Promise<CampusPlace>;

  createService(dto: CreateServiceDTO, actorId: string, ipAddress: string): Promise<CampusService>;
  updateService(id: string, dto: UpdateServiceDTO, actorId: string, ipAddress: string): Promise<CampusService>;
  deleteService(id: string, actorId: string, ipAddress: string): Promise<void>;
}

import type { TransactionContext } from '../../../shared/application/unit-of-work';
import type {
  Building,
  BuildingProps,
  CampusPlace,
  CampusPlaceProps,
  CampusService,
  CampusServiceProps,
  CampusServiceType,
} from '../models/domain/building';
import type { Faculty } from '../models/domain/faculty';
import type { SportsFacility, SportsFacilityProps } from '../models/domain/sports';
import type { AcademicProgram } from '../models/domain/program';

export interface PlacesFilter {
  buildingId?: string;
  type?: string;
  minCapacity?: number;
}

export interface ServicesFilter {
  serviceType?: CampusServiceType;
  buildingId?: string;
}

export interface ProgramsFilter {
  facultyId?: string;
  degreeLevel?: 'PREGRADO' | 'POSGRADO';
  activeOnly?: boolean;
}

export interface CampusAuditEntry {
  actorId: string;
  action: string;
  targetEntity: string;
  targetId: string;
  payload: Record<string, unknown>;
  ipAddress: string;
}

export interface ICampusRepository {
  // Buildings
  findActiveBuildings(): Promise<Building[]>;
  findAllBuildings(): Promise<Building[]>;
  findBuildingByIdOrCode(identifier: string): Promise<Building | null>;
  createBuilding(building: Building): Promise<Building>;
  updateBuilding(id: string, data: Partial<BuildingProps>): Promise<Building>;
  updateBuildingStatus(id: string, isActive: boolean): Promise<Building>;
  countFutureEventsInBuilding(buildingId: string): Promise<number>;

  // Places / Classrooms
  findActivePlaces(filter?: PlacesFilter): Promise<CampusPlace[]>;
  findPlaceById(id: string): Promise<CampusPlace | null>;
  createPlace(place: CampusPlace): Promise<CampusPlace>;
  updatePlace(id: string, data: Partial<CampusPlaceProps>): Promise<CampusPlace>;
  updatePlaceStatus(id: string, isActive: boolean): Promise<CampusPlace>;
  countFutureEventsInPlace(buildingId: string, placeName: string): Promise<number>;

  // Services
  findActiveServices(filter?: ServicesFilter): Promise<CampusService[]>;
  findServiceById(id: string): Promise<CampusService | null>;
  createService(service: CampusService): Promise<CampusService>;
  updateService(id: string, data: Partial<CampusServiceProps>): Promise<CampusService>;
  deleteService(id: string): Promise<void>;

  // Faculties, Sports Facilities, and Programs
  findActiveFaculties(): Promise<Faculty[]>;
  findFacultyById(id: string): Promise<Faculty | null>;
  findActiveSportsFacilities(): Promise<SportsFacility[]>;
  findSportsFacilityById(id: string, tx?: TransactionContext): Promise<SportsFacility | null>;
  findSportsFacilityByCodeOrSvgId(
    code: string,
    svgElementId: string,
    excludeId?: string,
    tx?: TransactionContext,
  ): Promise<SportsFacility | null>;
  createSportsFacility(facility: SportsFacility, tx?: TransactionContext): Promise<SportsFacility>;
  updateSportsFacility(
    id: string,
    data: Partial<SportsFacilityProps>,
    tx?: TransactionContext,
  ): Promise<SportsFacility>;
  findAcademicPrograms(filter?: ProgramsFilter): Promise<AcademicProgram[]>;

  // Audit
  logAudit(entry: CampusAuditEntry, tx?: TransactionContext): Promise<void>;
}

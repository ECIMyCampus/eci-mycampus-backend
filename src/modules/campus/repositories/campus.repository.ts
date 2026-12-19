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
  findBuildingByIdOrCode(identifier: string, options?: { activeOnly?: boolean }): Promise<Building | null>;
  createBuilding(building: Building, tx?: TransactionContext): Promise<Building>;
  updateBuilding(id: string, data: Partial<BuildingProps>, tx?: TransactionContext): Promise<Building>;
  updateBuildingStatus(id: string, isActive: boolean, tx?: TransactionContext): Promise<Building>;
  lockBuildingForUpdate(buildingId: string, tx: TransactionContext): Promise<void>;
  countFutureEventsInBuilding(buildingId: string, tx?: TransactionContext): Promise<number>;

  // Places / Classrooms
  findActivePlaces(filter?: PlacesFilter): Promise<CampusPlace[]>;
  findPlaceById(id: string): Promise<CampusPlace | null>;
  createPlace(place: CampusPlace, tx?: TransactionContext): Promise<CampusPlace>;
  updatePlace(id: string, data: Partial<CampusPlaceProps>, tx?: TransactionContext): Promise<CampusPlace>;
  updatePlaceStatus(id: string, isActive: boolean, tx?: TransactionContext): Promise<CampusPlace>;
  lockPlaceForUpdate(placeId: string, tx: TransactionContext): Promise<void>;
  countFutureEventsInPlace(buildingId: string, placeName: string, tx?: TransactionContext): Promise<number>;

  // Services
  findActiveServices(filter?: ServicesFilter): Promise<CampusService[]>;
  findServiceById(id: string): Promise<CampusService | null>;
  createService(service: CampusService, tx?: TransactionContext): Promise<CampusService>;
  updateService(id: string, data: Partial<CampusServiceProps>, tx?: TransactionContext): Promise<CampusService>;
  deleteService(id: string, tx?: TransactionContext): Promise<void>;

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

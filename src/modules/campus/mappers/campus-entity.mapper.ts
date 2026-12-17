import type {
  Building as BuildingEntity,
  CampusPlace as CampusPlaceEntity,
  CampusService as CampusServiceEntity,
  Faculty as FacultyEntity,
  SportsFacility as SportsFacilityEntity,
  AcademicProgram as AcademicProgramEntity,
} from '@prisma/client';
import { Building, CampusPlace, CampusService } from '../models/domain/building';
import { Faculty } from '../models/domain/faculty';
import { SportsFacility } from '../models/domain/sports';
import { AcademicProgram } from '../models/domain/program';

type BuildingWithRelations = BuildingEntity & {
  places?: CampusPlaceEntity[];
  services?: CampusServiceEntity[];
};

type FacultyWithRelations = FacultyEntity & {
  programs?: AcademicProgramEntity[];
};

type AcademicProgramWithFaculty = AcademicProgramEntity & {
  faculty?: {
    name: string;
    hexColor: string;
  } | null;
};

/**
 * Mapper de persistencia (Domain <-> Prisma Entity).
 */
export class CampusEntityMapper {
  toPlaceDomain(entity: CampusPlaceEntity): CampusPlace {
    return new CampusPlace({
      id: entity.id,
      buildingId: entity.buildingId,
      name: entity.name,
      floor: entity.floor,
      maxPhysicalCapacity: entity.maxPhysicalCapacity,
      type: (entity as { type?: string }).type ?? 'AULA',
      isActive: entity.isActive,
    });
  }

  toServiceDomain(entity: CampusServiceEntity): CampusService {
    return new CampusService({
      id: entity.id,
      name: entity.name,
      serviceType: entity.serviceType,
      operatingHours: entity.operatingHours,
      phone: entity.phone,
      buildingId: entity.buildingId,
      isActive: (entity as { isActive?: boolean }).isActive ?? true,
    });
  }

  toBuildingDomain(entity: BuildingWithRelations): Building {
    return new Building({
      id: entity.id,
      code: entity.code,
      name: entity.name,
      description: entity.description,
      svgElementId: entity.svgElementId,
      imageUrl: entity.imageUrl,
      floorsCount: entity.floorsCount,
      academicInfo: entity.academicInfo,
      latitude: entity.latitude,
      longitude: entity.longitude,
      isActive: entity.isActive,
      places: entity.places?.map((p) => this.toPlaceDomain(p)),
      services: entity.services?.map((s) => this.toServiceDomain(s)),
    });
  }

  toProgramDomain(entity: AcademicProgramWithFaculty): AcademicProgram {
    return new AcademicProgram({
      id: entity.id,
      name: entity.name,
      code: entity.code,
      degreeLevel: entity.degreeLevel as 'PREGRADO' | 'POSGRADO',
      facultyId: entity.facultyId,
      facultyName: entity.faculty?.name ?? null,
      accentColor: entity.faculty?.hexColor ?? null,
      officialUrl: null,
      isActive: entity.isActive,
    });
  }

  toFacultyDomain(entity: FacultyWithRelations): Faculty {
    return new Faculty({
      id: entity.id,
      name: entity.name,
      slug: entity.slug,
      hexColor: entity.hexColor,
      isActive: entity.isActive,
      createdAt: entity.createdAt,
      programs: entity.programs?.map((p) =>
        this.toProgramDomain({
          ...p,
          faculty: { name: entity.name, hexColor: entity.hexColor },
        }),
      ),
    });
  }

  toSportsDomain(entity: SportsFacilityEntity): SportsFacility {
    return new SportsFacility({
      id: entity.id,
      code: entity.code,
      name: entity.name,
      sportTypes: entity.sportTypes,
      svgElementId: entity.svgElementId,
      latitude: entity.latitude,
      longitude: entity.longitude,
      isActive: entity.isActive,
    });
  }
}

import type { Building, CampusPlace, CampusService } from '../models/domain/building';
import type { Faculty } from '../models/domain/faculty';
import type { SportsFacility } from '../models/domain/sports';
import type { AcademicProgram } from '../models/domain/program';
import type {
  BuildingResponseDTO,
  CampusPlaceResponseDTO,
  CampusServiceResponseDTO,
  FacultyResponseDTO,
  SportsFacilityResponseDTO,
  AcademicProgramResponseDTO,
} from '../models/dto/response/campus.response.dto';

/**
 * Mapper de frontera HTTP (Domain -> ResponseDTO).
 */
export class CampusMapper {
  toPlaceResponse(place: CampusPlace): CampusPlaceResponseDTO {
    return {
      id: place.id ?? '',
      buildingId: place.buildingId,
      name: place.name,
      floor: place.floor,
      maxPhysicalCapacity: place.maxPhysicalCapacity,
      type: place.type,
      isActive: place.isActive,
    };
  }

  toServiceResponse(service: CampusService): CampusServiceResponseDTO {
    return {
      id: service.id ?? '',
      name: service.name,
      serviceType: service.serviceType,
      operatingHours: service.operatingHours,
      phone: service.phone,
      buildingId: service.buildingId,
      buildingName: service.buildingName,
      isActive: service.isActive,
    };
  }

  toBuildingResponse(building: Building): BuildingResponseDTO {
    return {
      id: building.id ?? '',
      code: building.code,
      name: building.name,
      description: building.description,
      svgElementId: building.svgElementId,
      hasSvgGeometry: building.hasSvgGeometry,
      imageUrl: building.imageUrl,
      floorsCount: building.floorsCount,
      academicInfo: building.academicInfo,
      latitude: building.latitude,
      longitude: building.longitude,
      isActive: building.isActive,
      places: building.places.map((p) => this.toPlaceResponse(p)),
      services: building.services.map((s) => this.toServiceResponse(s)),
    };
  }

  toFacultyResponse(faculty: Faculty): FacultyResponseDTO {
    return {
      id: faculty.id ?? '',
      name: faculty.name,
      slug: faculty.slug,
      hexColor: faculty.hexColor,
      isActive: faculty.isActive,
      programs: faculty.programs?.map((p) => this.toProgramResponse(p)),
    };
  }

  toProgramResponse(program: AcademicProgram): AcademicProgramResponseDTO {
    return {
      id: program.id ?? '',
      name: program.name,
      code: program.code,
      degreeLevel: program.degreeLevel,
      facultyId: program.facultyId,
      facultyName: program.facultyName ?? null,
      accentColor: program.accentColor ?? null,
      officialUrl: program.officialUrl ?? null,
      isActive: program.isActive,
    };
  }

  toSportsResponse(facility: SportsFacility): SportsFacilityResponseDTO {
    return {
      id: facility.id ?? '',
      code: facility.code,
      name: facility.name,
      sportTypes: facility.sportTypes,
      svgElementId: facility.svgElementId,
      latitude: facility.latitude,
      longitude: facility.longitude,
      isActive: facility.isActive,
    };
  }
}

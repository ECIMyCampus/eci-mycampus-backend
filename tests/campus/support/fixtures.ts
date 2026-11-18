import {
  Building,
  CampusPlace,
  CampusService,
  type BuildingProps,
  type CampusPlaceProps,
  type CampusServiceProps,
} from '../../../src/modules/campus/models/domain/building';
import { Faculty, type FacultyProps } from '../../../src/modules/campus/models/domain/faculty';
import { SportsFacility, type SportsFacilityProps } from '../../../src/modules/campus/models/domain/sports';
import { AcademicProgram, type AcademicProgramProps } from '../../../src/modules/campus/models/domain/program';
import type {
  CampusAuditEntry,
  ICampusRepository,
  PlacesFilter,
  ProgramsFilter,
  ServicesFilter,
} from '../../../src/modules/campus/repositories/campus.repository';

export function buildBuilding(overrides: Partial<BuildingProps> = {}): Building {
  const place = new CampusPlace({
    id: 'place-1',
    buildingId: overrides.id ?? 'bld-1',
    name: 'Salón A-101',
    floor: 'Piso 1',
    maxPhysicalCapacity: 30,
    type: 'AULA',
    isActive: true,
  });

  const service = new CampusService({
    id: 'srv-1',
    name: 'Cafetería Central',
    serviceType: 'CAFETERIA',
    operatingHours: '07:00 - 18:00',
    phone: '1234567',
    buildingId: overrides.id ?? 'bld-1',
    isActive: true,
  });

  return new Building({
    id: 'bld-1',
    code: 'BLQ-A',
    name: 'Edificio A',
    description: 'Aulas generales y decanatura',
    svgElementId: 'ECI-BLQ-A',
    imageUrl: 'https://example.com/a.jpg',
    floorsCount: 3,
    academicInfo: 'Facultad de Sistemas',
    latitude: 4.78282,
    longitude: -74.04252,
    isActive: true,
    places: [place],
    services: [service],
    ...overrides,
  });
}

export function buildFaculty(overrides: Partial<FacultyProps> = {}): Faculty {
  const program = new AcademicProgram({
    id: 'prog-1',
    name: 'Ingeniería de Sistemas',
    code: 'ESIS',
    degreeLevel: 'PREGRADO',
    facultyId: overrides.id ?? 'fac-1',
    isActive: true,
  });

  return new Faculty({
    id: 'fac-1',
    name: 'Ingeniería de Sistemas',
    slug: 'sistemas',
    hexColor: '#8B0000',
    isActive: true,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    programs: [program],
    ...overrides,
  });
}

export function buildSportsFacility(overrides: Partial<SportsFacilityProps> = {}): SportsFacility {
  return new SportsFacility({
    id: 'sport-1',
    code: 'CANCHA-FUTBOL',
    name: 'Cancha de Fútbol 11',
    sportTypes: ['Fútbol', 'Ultimate'],
    svgElementId: 'ECI-SPORT-FUTBOL',
    latitude: 4.78308,
    longitude: -74.04564,
    isActive: true,
    ...overrides,
  });
}

export function buildProgram(overrides: Partial<AcademicProgramProps> = {}): AcademicProgram {
  return new AcademicProgram({
    id: 'prog-1',
    name: 'Ingeniería de Sistemas',
    code: 'ESIS',
    degreeLevel: 'PREGRADO',
    facultyId: 'fac-1',
    isActive: true,
    ...overrides,
  });
}

export class InMemoryCampusRepository implements ICampusRepository {
  readonly buildings = new Map<string, Building>();
  readonly places = new Map<string, CampusPlace>();
  readonly services = new Map<string, CampusService>();
  readonly faculties = new Map<string, Faculty>();
  readonly sports = new Map<string, SportsFacility>();
  readonly programs = new Map<string, AcademicProgram>();
  readonly auditLogs: CampusAuditEntry[] = [];

  // Mapeos para simulación de eventos futuros activos (RN-013)
  futureEventsPerBuilding = new Map<string, number>();
  futureEventsPerPlace = new Map<string, number>();

  // ---------------------------------------------------------------------------
  // Edificios
  // ---------------------------------------------------------------------------

  async findActiveBuildings(): Promise<Building[]> {
    return [...this.buildings.values()].filter((b) => b.isActive);
  }

  async findAllBuildings(): Promise<Building[]> {
    return [...this.buildings.values()];
  }

  async findBuildingByIdOrCode(identifier: string): Promise<Building | null> {
    for (const b of this.buildings.values()) {
      if (b.id === identifier || b.code === identifier || (b.svgElementId && b.svgElementId === identifier)) {
        return b;
      }
    }
    return null;
  }

  async createBuilding(building: Building): Promise<Building> {
    const id = building.id ?? `bld-${Date.now()}`;
    const saved = new Building({ ...building, id });
    this.buildings.set(id, saved);
    return saved;
  }

  async updateBuilding(id: string, data: Partial<BuildingProps>): Promise<Building> {
    const existing = this.buildings.get(id);
    if (!existing) throw new Error('Building not found');
    const updated = new Building({
      ...existing,
      ...data,
      id,
    });
    this.buildings.set(id, updated);
    return updated;
  }

  async updateBuildingStatus(id: string, isActive: boolean): Promise<Building> {
    const existing = this.buildings.get(id);
    if (!existing) throw new Error('Building not found');
    const updated = new Building({
      ...existing,
      isActive,
    });
    this.buildings.set(id, updated);
    return updated;
  }

  async countFutureEventsInBuilding(buildingId: string): Promise<number> {
    return this.futureEventsPerBuilding.get(buildingId) ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Lugares / Aulas
  // ---------------------------------------------------------------------------

  async findActivePlaces(filter?: PlacesFilter): Promise<CampusPlace[]> {
    return [...this.places.values()].filter((p) => {
      if (!p.isActive) return false;
      if (filter?.buildingId && p.buildingId !== filter.buildingId) return false;
      if (filter?.type && p.type !== filter.type) return false;
      if (filter?.minCapacity && p.maxPhysicalCapacity < filter.minCapacity) return false;
      return true;
    });
  }

  async findPlaceById(id: string): Promise<CampusPlace | null> {
    return this.places.get(id) ?? null;
  }

  async createPlace(place: CampusPlace): Promise<CampusPlace> {
    const id = place.id ?? `plc-${Date.now()}`;
    const saved = new CampusPlace({ ...place, id });
    this.places.set(id, saved);
    return saved;
  }

  async updatePlace(id: string, data: Partial<CampusPlaceProps>): Promise<CampusPlace> {
    const existing = this.places.get(id);
    if (!existing) throw new Error('Place not found');
    const updated = new CampusPlace({
      ...existing,
      ...data,
      id,
    });
    this.places.set(id, updated);
    return updated;
  }

  async updatePlaceStatus(id: string, isActive: boolean): Promise<CampusPlace> {
    const existing = this.places.get(id);
    if (!existing) throw new Error('Place not found');
    const updated = new CampusPlace({
      ...existing,
      isActive,
    });
    this.places.set(id, updated);
    return updated;
  }

  async countFutureEventsInPlace(buildingId: string, placeName: string): Promise<number> {
    const key = `${buildingId}:${placeName.toLowerCase()}`;
    return this.futureEventsPerPlace.get(key) ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Servicios
  // ---------------------------------------------------------------------------

  async findActiveServices(filter?: ServicesFilter): Promise<CampusService[]> {
    return [...this.services.values()].filter((s) => {
      if (!s.isActive) return false;
      if (filter?.serviceType && s.serviceType !== filter.serviceType) return false;
      if (filter?.buildingId && s.buildingId !== filter.buildingId) return false;
      return true;
    });
  }

  async findServiceById(id: string): Promise<CampusService | null> {
    return this.services.get(id) ?? null;
  }

  async createService(service: CampusService): Promise<CampusService> {
    const id = service.id ?? `srv-${Date.now()}`;
    const saved = new CampusService({ ...service, id });
    this.services.set(id, saved);
    return saved;
  }

  async updateService(id: string, data: Partial<CampusServiceProps>): Promise<CampusService> {
    const existing = this.services.get(id);
    if (!existing) throw new Error('Service not found');
    const updated = new CampusService({
      ...existing,
      ...data,
      id,
    });
    this.services.set(id, updated);
    return updated;
  }

  async deleteService(id: string): Promise<void> {
    this.services.delete(id);
  }

  // ---------------------------------------------------------------------------
  // Facultades, Deportes y Programas
  // ---------------------------------------------------------------------------

  async findActiveFaculties(): Promise<Faculty[]> {
    return [...this.faculties.values()].filter((f) => f.isActive);
  }

  async findActiveSportsFacilities(): Promise<SportsFacility[]> {
    return [...this.sports.values()].filter((s) => s.isActive);
  }

  async findAcademicPrograms(filter?: ProgramsFilter): Promise<AcademicProgram[]> {
    return [...this.programs.values()].filter((p) => {
      if (!p.isActive) return false;
      if (filter?.facultyId && p.facultyId !== filter.facultyId) return false;
      if (filter?.degreeLevel && p.degreeLevel !== filter.degreeLevel) return false;
      return true;
    });
  }

  // ---------------------------------------------------------------------------
  // Auditoría
  // ---------------------------------------------------------------------------

  async logAudit(entry: CampusAuditEntry): Promise<void> {
    this.auditLogs.push(entry);
  }
}

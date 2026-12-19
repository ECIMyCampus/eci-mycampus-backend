import { TransactionContext, type IUnitOfWork } from '../../../src/shared/application/unit-of-work';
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

  // Mappings for simulating active future events (RN-013)
  futureEventsPerBuilding = new Map<string, number>();
  futureEventsPerPlace = new Map<string, number>();

  // ---------------------------------------------------------------------------
  // Buildings
  // ---------------------------------------------------------------------------

  async findActiveBuildings(): Promise<Building[]> {
    return [...this.buildings.values()].filter((b) => b.isActive);
  }

  async findAllBuildings(): Promise<Building[]> {
    return [...this.buildings.values()];
  }

  async findBuildingByIdOrCode(identifier: string, options?: { activeOnly?: boolean }): Promise<Building | null> {
    for (const b of this.buildings.values()) {
      if (options?.activeOnly && !b.isActive) continue;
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

  async lockBuildingForUpdate(_buildingId: string): Promise<void> {
    // No-op in single-threaded in-memory test double.
  }

  async lockPlaceForUpdate(_placeId: string): Promise<void> {
    // No-op in single-threaded in-memory test double.
  }

  async countFutureEventsInBuilding(buildingId: string): Promise<number> {
    return this.futureEventsPerBuilding.get(buildingId) ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Places / Classrooms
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
  // Services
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
  // Faculties, Sports Facilities, and Programs
  // ---------------------------------------------------------------------------

  async findActiveFaculties(): Promise<Faculty[]> {
    return [...this.faculties.values()].filter((f) => f.isActive);
  }

  async findFacultyById(id: string): Promise<Faculty | null> {
    return this.faculties.get(id) ?? null;
  }

  async findActiveSportsFacilities(): Promise<SportsFacility[]> {
    return [...this.sports.values()].filter((s) => s.isActive);
  }

  async findSportsFacilityById(id: string): Promise<SportsFacility | null> {
    return this.sports.get(id) ?? null;
  }

  async findSportsFacilityByCodeOrSvgId(
    code: string,
    svgElementId: string,
    excludeId?: string,
  ): Promise<SportsFacility | null> {
    for (const s of this.sports.values()) {
      if (excludeId && s.id === excludeId) continue;
      if (s.code === code || s.svgElementId === svgElementId) {
        return s;
      }
    }
    return null;
  }

  async createSportsFacility(facility: SportsFacility): Promise<SportsFacility> {
    const id = facility.id ?? `sport-${Date.now()}-${this.sports.size}`;
    const saved = new SportsFacility({ ...facility, id });
    this.sports.set(id, saved);
    return saved;
  }

  async updateSportsFacility(
    id: string,
    data: Partial<SportsFacilityProps>,
  ): Promise<SportsFacility> {
    const existing = this.sports.get(id);
    if (!existing) throw new Error('SportsFacility not found');
    const definedEntries = Object.entries(data).filter(([, value]) => value !== undefined);
    const updated = new SportsFacility({
      ...existing,
      ...(Object.fromEntries(definedEntries) as Partial<SportsFacilityProps>),
      id,
    });
    this.sports.set(id, updated);
    return updated;
  }

  async findAcademicPrograms(filter?: ProgramsFilter): Promise<AcademicProgram[]> {
    const activeOnly = filter?.activeOnly ?? true;
    return [...this.programs.values()]
      .filter((p) => {
        if (activeOnly && !p.isActive) return false;
        if (filter?.facultyId && p.facultyId !== filter.facultyId) return false;
        if (filter?.degreeLevel && p.degreeLevel !== filter.degreeLevel) return false;
        return true;
      })
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => {
        const faculty = this.faculties.get(p.facultyId);
        return new AcademicProgram({
          id: p.id,
          name: p.name,
          code: p.code,
          degreeLevel: p.degreeLevel,
          facultyId: p.facultyId,
          facultyName: p.facultyName ?? faculty?.name ?? null,
          accentColor: p.accentColor ?? faculty?.hexColor ?? null,
          officialUrl: p.officialUrl,
          isActive: p.isActive,
        });
      });
  }

  // ---------------------------------------------------------------------------
  // Audit
  // ---------------------------------------------------------------------------

  async logAudit(entry: CampusAuditEntry): Promise<void> {
    this.auditLogs.push(entry);
  }
}

class InMemoryCampusTransactionContext extends TransactionContext {}

/** Atomic in-memory UnitOfWork for campus tests: rolls back sports + audit state on failure. */
export function createInMemoryCampusUnitOfWork(repository: InMemoryCampusRepository): IUnitOfWork {
  return {
    async execute<T>(work: (tx: TransactionContext) => Promise<T>): Promise<T> {
      const sportsSnapshot = new Map(repository.sports);
      const auditSnapshot = [...repository.auditLogs];
      try {
        return await work(new InMemoryCampusTransactionContext());
      } catch (error) {
        repository.sports.clear();
        for (const [k, v] of sportsSnapshot) {
          repository.sports.set(k, v);
        }
        repository.auditLogs.length = 0;
        repository.auditLogs.push(...auditSnapshot);
        throw error;
      }
    },
  };
}

export function createInMemoryNavigationRepository() {
  const nodes = [
    { id: 'nav-blq-a', code: 'BLQ-A', name: 'Bloque A - Aulas', category: 'ACADEMICO', hasElevator: true, buildingId: 'bld-blq-a' },
    { id: 'nav-blq-b', code: 'BLQ-B', name: 'Bloque B - Laboratorios', category: 'LABORATORIO', hasElevator: true, buildingId: 'bld-blq-b' },
    { id: 'nav-blq-c', code: 'BLQ-C', name: 'Bloque C - Rectoría y Administración', category: 'ADMINISTRATIVO', hasElevator: true, buildingId: 'bld-blq-c' },
    { id: 'nav-blq-d', code: 'BLQ-D', name: 'Bloque D - Posgrados', category: 'ACADEMICO', hasElevator: true, buildingId: 'bld-blq-d' },
    { id: 'nav-blq-e', code: 'BLQ-E', name: 'Bloque E - Cafetería Central', category: 'SERVICIOS', hasElevator: false, buildingId: 'bld-blq-e' },
    { id: 'nav-blq-f', code: 'BLQ-F', name: 'Bloque F - Aulas', category: 'ACADEMICO', hasElevator: true, buildingId: 'bld-blq-f' },
    { id: 'nav-blq-g', code: 'BLQ-G', name: 'Bloque G - Auditorio Mayor', category: 'AUDITORIO', hasElevator: true, buildingId: 'bld-blq-g' },
    { id: 'nav-blq-h', code: 'BLQ-H', name: 'Bloque H - Decanaturas', category: 'ADMINISTRATIVO', hasElevator: true, buildingId: 'bld-blq-h' },
    { id: 'nav-blq-i', code: 'BLQ-I', name: 'Bloque I - Talleres', category: 'TALLER', hasElevator: false, buildingId: 'bld-blq-i' },
    { id: 'nav-blq-l', code: 'BLQ-L', name: 'Bloque L - Innovación y Desarrollo', category: 'INNOVACION', hasElevator: true, buildingId: 'bld-blq-l' },
    { id: 'nav-bib-llr', code: 'BIB-LLR', name: 'Biblioteca Central', category: 'BIBLIOTECA', hasElevator: true, buildingId: 'bld-bib-llr' },
    { id: 'nav-plazoleta', code: 'PLAZOLETA', name: 'Plazoleta Central', category: 'ESPACIO_ABIERTO', hasElevator: true, buildingId: null },
    { id: 'nav-coliseo', code: 'COLISEO', name: 'Coliseo Deportivo', category: 'DEPORTIVO', hasElevator: true, buildingId: null },
  ];

  const byCode = new Map(nodes.map((n) => [n.code, n]));
  const edges: Array<{
    fromCode: string;
    toCode: string;
    distanceMeters: number;
    accessible: boolean;
    instruction: string;
  }> = [];
  const addBi = (from: string, to: string, distanceMeters: number, accessible: boolean) => {
    const fromName = byCode.get(from)!.name;
    const toName = byCode.get(to)!.name;
    edges.push(
      { fromCode: from, toCode: to, distanceMeters, accessible, instruction: `Avanza ${distanceMeters}m hacia ${toName}.` },
      { fromCode: to, toCode: from, distanceMeters, accessible, instruction: `Avanza ${distanceMeters}m hacia ${fromName}.` },
    );
  };

  addBi('BLQ-A', 'PLAZOLETA', 50, true);
  addBi('BLQ-B', 'PLAZOLETA', 60, true);
  addBi('BLQ-C', 'PLAZOLETA', 40, true);
  addBi('BLQ-D', 'BLQ-C', 70, true);
  addBi('BLQ-E', 'PLAZOLETA', 35, true);
  addBi('BLQ-F', 'BLQ-E', 65, true);
  addBi('BLQ-G', 'BLQ-F', 80, true);
  addBi('BLQ-H', 'BLQ-G', 55, true);
  addBi('BLQ-I', 'BLQ-H', 90, false);
  addBi('BLQ-L', 'BLQ-B', 120, true);
  addBi('BLQ-L', 'COLISEO', 150, true);
  addBi('BIB-LLR', 'PLAZOLETA', 45, true);
  addBi('COLISEO', 'BLQ-A', 180, true);

  return {
    async findActiveGraph() {
      return { nodes, edges };
    },
  };
}

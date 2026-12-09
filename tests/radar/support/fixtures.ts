import type {
  BuildingMapPinDTO,
  RadarEventItemDTO,
} from '../../../src/modules/radar/models/dto/response/radar.response.dto';
import type { MapPinsQueryDTO, RadarQueryDTO } from '../../../src/modules/radar/models/dto/request/radar.request.dto';
import type { IRadarRepository } from '../../../src/modules/radar/repositories/radar.repository';
import type { UserContextForTieBreaker } from '../../../src/modules/radar/services/tie-breaker.service';

export function buildRadarEvent(overrides: Partial<RadarEventItemDTO> = {}): RadarEventItemDTO {
  const start = overrides.startTime ?? '2026-11-20T10:00:00.000Z';
  const end = overrides.endTime ?? '2026-11-20T12:00:00.000Z';

  return {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111111',
    title: overrides.title ?? 'Hackathon ECI',
    description: overrides.description ?? 'Maratón de desarrollo',
    category: overrides.category ?? 'ACADEMICO',
    facultyId: overrides.facultyId ?? 'fac-sistemas',
    organizerId: overrides.organizerId ?? 'u-org',
    organizerName: overrides.organizerName ?? 'Semillero Algoritmia',
    buildingId: overrides.buildingId ?? 'BLQ-A',
    buildingName: overrides.buildingName ?? 'Bloque A - Aulas',
    specificLocation: overrides.specificLocation ?? 'A-201',
    startTime: start,
    endTime: end,
    status: overrides.status ?? 'PUBLICADO',
    accessType: overrides.accessType ?? 'LIBRE',
    price: overrides.price ?? '0.00',
    isPublic: overrides.isPublic ?? true,
    requiresRegistration: overrides.requiresRegistration ?? false,
    maxCapacity: overrides.maxCapacity ?? 50,
    availableCapacity: overrides.availableCapacity ?? 50,
    imageUrl: overrides.imageUrl ?? null,
    tags: overrides.tags ?? ['tecnologia', 'programacion'],
    modality: overrides.modality ?? 'PRESENCIAL',
    isFeatured: overrides.isFeatured ?? false,
    temporalStatus: overrides.temporalStatus ?? 'PROXIMO',
    isLive: overrides.isLive ?? false,
    createdAt: overrides.createdAt ?? '2026-11-01T12:00:00.000Z',
  };
}

export class InMemoryRadarRepository implements IRadarRepository {
  events: RadarEventItemDTO[] = [];
  mapPins: BuildingMapPinDTO[] = [];
  users: Map<string, UserContextForTieBreaker> = new Map();

  async findRadarEvents(query: RadarQueryDTO): Promise<{
    events: RadarEventItemDTO[];
    total: number;
    activeCount: number;
    upcomingCount: number;
  }> {
    let filtered = this.events.filter((e) => e.status === 'PUBLICADO' && e.isPublic);

    if (query.category) {
      filtered = filtered.filter((e) => e.category === query.category);
    }
    if (query.facultyId) {
      filtered = filtered.filter((e) => e.facultyId === query.facultyId);
    }
    if (query.buildingId) {
      filtered = filtered.filter((e) => e.buildingId === query.buildingId);
    }
    if (query.modality) {
      filtered = filtered.filter((e) => e.modality === query.modality);
    }
    if (query.accessType) {
      filtered = filtered.filter((e) => e.accessType === query.accessType);
    }
    if (query.isFree !== undefined) {
      filtered = filtered.filter((e) => (query.isFree ? parseFloat(e.price) === 0 : parseFloat(e.price) > 0));
    }
    if (query.featuredOnly) {
      filtered = filtered.filter((e) => e.isFeatured);
    }
    if (query.activeOnly) {
      filtered = filtered.filter((e) => e.temporalStatus === 'EN_CURSO');
    }
    if (query.search) {
      const s = query.search.toLowerCase();
      filtered = filtered.filter(
        (e) =>
          e.title.toLowerCase().includes(s) ||
          e.description.toLowerCase().includes(s) ||
          e.organizerName.toLowerCase().includes(s) ||
          e.tags.some((t) => t.toLowerCase().includes(s)),
      );
    }

    const total = filtered.length;
    const startIdx = (query.page - 1) * query.limit;
    const paginated = filtered.slice(startIdx, startIdx + query.limit);

    const activeCount = this.events.filter(
      (e) => e.status === 'PUBLICADO' && e.isPublic && e.temporalStatus === 'EN_CURSO',
    ).length;
    const upcomingCount = this.events.filter(
      (e) => e.status === 'PUBLICADO' && e.isPublic && e.temporalStatus === 'PROXIMO',
    ).length;

    return { events: paginated, total, activeCount, upcomingCount };
  }

  async findFeaturedEvents(limit = 6): Promise<RadarEventItemDTO[]> {
    return this.events
      .filter((e) => e.status === 'PUBLICADO' && e.isPublic && e.isFeatured)
      .slice(0, limit);
  }

  private toPublicPin(pin: BuildingMapPinDTO, includeEvents: boolean): BuildingMapPinDTO {
    if (includeEvents) {
      return pin;
    }

    return {
      ...pin,
      totalEvents: 0,
      hasLiveEvents: false,
      events: [],
    };
  }

  async findMapPins(_query: MapPinsQueryDTO, includeEvents = false): Promise<BuildingMapPinDTO[]> {
    return this.mapPins.map((pin) => this.toPublicPin(pin, includeEvents));
  }

  async findBuildingMapPin(buildingId: string, includeEvents = false): Promise<BuildingMapPinDTO | null> {
    const pin = this.mapPins.find((p) => p.buildingId === buildingId) ?? null;
    return pin ? this.toPublicPin(pin, includeEvents) : null;
  }

  async getUserContext(userId: string): Promise<UserContextForTieBreaker | null> {
    return this.users.get(userId) ?? null;
  }
}

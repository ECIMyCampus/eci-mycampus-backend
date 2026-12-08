import { ResourceNotFoundException } from '../../../../shared/errors/app.exception';
import type {
  BuildingMapPinDTO,
  RadarEventItemDTO,
  RadarFeedResponseDTO,
} from '../../models/dto/response/radar.response.dto';
import type { MapPinsQueryDTO, RadarQueryDTO } from '../../models/dto/request/radar.request.dto';
import type { IRadarRepository } from '../../repositories/radar.repository';
import type { IRadarService } from '../radar.service';
import { TieBreakerService, type UserContextForTieBreaker } from '../tie-breaker.service';

function stripEventsFromPin(pin: BuildingMapPinDTO): BuildingMapPinDTO {
  return {
    ...pin,
    totalEvents: 0,
    hasLiveEvents: false,
    events: [],
  };
}

export class RadarServiceImpl implements IRadarService {
  constructor(
    private readonly radarRepository: IRadarRepository,
    private readonly tieBreakerService: TieBreakerService = new TieBreakerService(),
  ) {}

  async getRadarFeed(query: RadarQueryDTO, userId?: string): Promise<RadarFeedResponseDTO> {
    let userContext: UserContextForTieBreaker | undefined;
    if (userId) {
      const found = await this.radarRepository.getUserContext(userId);
      if (found) {
        userContext = found;
      }
    }

    const { events, total, activeCount, upcomingCount } = await this.radarRepository.findRadarEvents(query);

    // RN-007: Algoritmo determinista de desempate en la misma franja horaria
    const sortedEvents = this.tieBreakerService.sort(events, userContext);

    const totalPages = Math.ceil(total / query.limit) || 1;

    return {
      data: sortedEvents,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages,
      },
      activeEventsCount: activeCount,
      upcomingEventsCount: upcomingCount,
    };
  }

  async getFeaturedEvents(limit = 6): Promise<RadarEventItemDTO[]> {
    return this.radarRepository.findFeaturedEvents(limit);
  }

  async getMapPins(query: MapPinsQueryDTO, includeEvents = false): Promise<BuildingMapPinDTO[]> {
    const pins = await this.radarRepository.findMapPins(query, includeEvents);
    return includeEvents ? pins : pins.map(stripEventsFromPin);
  }

  async getBuildingMapPin(buildingId: string, includeEvents = false): Promise<BuildingMapPinDTO> {
    const pin = await this.radarRepository.findBuildingMapPin(buildingId, includeEvents);
    if (!pin) {
      throw new ResourceNotFoundException(`Edificio con identificador '${buildingId}' no encontrado.`);
    }
    return includeEvents ? pin : stripEventsFromPin(pin);
  }
}

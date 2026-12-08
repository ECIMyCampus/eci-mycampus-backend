import type {
  BuildingMapPinDTO,
  RadarEventItemDTO,
} from '../models/dto/response/radar.response.dto';
import type { MapPinsQueryDTO, RadarQueryDTO } from '../models/dto/request/radar.request.dto';
import type { UserContextForTieBreaker } from '../services/tie-breaker.service';

export interface IRadarRepository {
  findRadarEvents(query: RadarQueryDTO): Promise<{ events: RadarEventItemDTO[]; total: number; activeCount: number; upcomingCount: number }>;
  findFeaturedEvents(limit?: number): Promise<RadarEventItemDTO[]>;
  findMapPins(query: MapPinsQueryDTO, includeEvents?: boolean): Promise<BuildingMapPinDTO[]>;
  findBuildingMapPin(buildingId: string, includeEvents?: boolean): Promise<BuildingMapPinDTO | null>;
  getUserContext(userId: string): Promise<UserContextForTieBreaker | null>;
}

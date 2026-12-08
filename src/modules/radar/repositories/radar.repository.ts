import type {
  BuildingMapPinDTO,
  RadarEventItemDTO,
} from '../models/dto/response/radar.response.dto';
import type { MapPinsQueryDTO, RadarQueryDTO } from '../models/dto/request/radar.request.dto';
import type { UserContextForTieBreaker } from '../services/tie-breaker.service';

export interface IRadarRepository {
  findRadarEvents(query: RadarQueryDTO): Promise<{ events: RadarEventItemDTO[]; total: number; activeCount: number; upcomingCount: number }>;
  findFeaturedEvents(limit?: number): Promise<RadarEventItemDTO[]>;
  /**
   * Returns campus building pins. When `includeEvents` is false (default / anonymous),
   * implementations must only query buildings and return empty event collections without
   * executing event queries (D-09 / MC-EVT-RF-01).
   */
  findMapPins(query: MapPinsQueryDTO, includeEvents?: boolean): Promise<BuildingMapPinDTO[]>;
  /**
   * Returns a single campus building pin by id. When `includeEvents` is false
   * (default / anonymous), implementations must only query the building record and
   * return empty event fields without executing event queries (D-09 / MC-EVT-RF-01).
   */
  findBuildingMapPin(buildingId: string, includeEvents?: boolean): Promise<BuildingMapPinDTO | null>;
  getUserContext(userId: string): Promise<UserContextForTieBreaker | null>;
}

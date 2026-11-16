import type {
  BuildingMapPinDTO,
  RadarEventItemDTO,
  RadarFeedResponseDTO,
} from '../models/dto/response/radar.response.dto';
import type { MapPinsQueryDTO, RadarQueryDTO } from '../models/dto/request/radar.request.dto';

export interface IRadarService {
  getRadarFeed(query: RadarQueryDTO, userId?: string): Promise<RadarFeedResponseDTO>;
  getFeaturedEvents(limit?: number): Promise<RadarEventItemDTO[]>;
  getMapPins(query: MapPinsQueryDTO): Promise<BuildingMapPinDTO[]>;
  getBuildingMapPin(buildingId: string): Promise<BuildingMapPinDTO>;
}

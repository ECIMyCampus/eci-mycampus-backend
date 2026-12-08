import type { FastifyReply, FastifyRequest } from 'fastify';
import type { MapPinsQueryDTO, RadarQueryDTO } from '../models/dto/request/radar.request.dto';
import type { IRadarService } from '../services/radar.service';

interface BuildingIdParam {
  buildingId: string;
}

export class RadarController {
  constructor(private readonly radarService: IRadarService) {}

  getRadarFeed = async (
    request: FastifyRequest<{ Querystring: RadarQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const userId = request.actor?.id;
    const feed = await this.radarService.getRadarFeed(request.query, userId);
    return reply.status(200).send(feed);
  };

  getFeatured = async (_request: FastifyRequest, reply: FastifyReply) => {
    const events = await this.radarService.getFeaturedEvents();
    return reply.status(200).send(events);
  };

  getMapPins = async (
    request: FastifyRequest<{ Querystring: MapPinsQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const includeEvents = Boolean(request.actor);
    const pins = await this.radarService.getMapPins(request.query, includeEvents);
    return reply.status(200).send(pins);
  };

  getBuildingMapPin = async (
    request: FastifyRequest<{ Params: BuildingIdParam }>,
    reply: FastifyReply,
  ) => {
    const includeEvents = Boolean(request.actor);
    const pin = await this.radarService.getBuildingMapPin(request.params.buildingId, includeEvents);
    return reply.status(200).send(pin);
  };
}

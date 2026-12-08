import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../../shared/security/auth.guard';
import type { RadarController } from '../controllers/radar.controller';
import {
  type MapPinsQueryDTO,
  MapPinsQuerySchema,
  type RadarQueryDTO,
  RadarQuerySchema,
} from '../models/dto/request/radar.request.dto';
import {
  BuildingMapPinSchema,
  RadarEventItemSchema,
  RadarFeedResponseSchema,
} from '../models/dto/response/radar.response.dto';

export function radarRoutes(controller: RadarController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    // Feed principal del Radar con algoritmo de desempate RN-007 y filtros multi-criterio RF-BUS-01/02
    app.get<{ Querystring: RadarQueryDTO }>(
      '/',
      {
        schema: {
          tags: ['Radar'],
          summary: 'Feed optimizado de eventos activos y próximos con desempate determinista (RF-RAD-01..05, RN-007)',
          querystring: RadarQuerySchema,
          response: { 200: RadarFeedResponseSchema },
        },
        preHandler: requireAuth,
      },
      controller.getRadarFeed,
    );

    // Vitrina de actividades insignia (RF-RAD-04)
    app.get(
      '/featured',
      {
        schema: {
          tags: ['Radar'],
          summary: 'Vitrina de eventos insignia destacados institucionalmente (RF-RAD-04)',
          response: { 200: z.array(RadarEventItemSchema) },
        },
        preHandler: requireAuth,
      },
      controller.getFeatured,
    );

    // Pines cartográficos consolidados en mapa de campus (RF-MAP-02, RF-MAP-03; sin sesión filtra eventos)
    app.get<{ Querystring: MapPinsQueryDTO }>(
      '/map/pins',
      {
        schema: {
          tags: ['Radar'],
          summary: 'Pines de edificios agrupando eventos simultáneos para el mapa del campus (RF-MAP-02)',
          querystring: MapPinsQuerySchema,
          response: { 200: z.array(BuildingMapPinSchema) },
        },
      },
      controller.getMapPins,
    );

    // Detalle interactivo de eventos en un edificio específico (RF-MAP-03; sin sesión filtra eventos)
    app.get<{ Params: { buildingId: string } }>(
      '/map/pins/:buildingId',
      {
        schema: {
          tags: ['Radar'],
          summary: 'Detalle de eventos agrupados en un bloque o edificio (RF-MAP-03)',
          params: z.object({ buildingId: z.string() }),
          response: { 200: BuildingMapPinSchema },
        },
      },
      controller.getBuildingMapPin,
    );
  };
}

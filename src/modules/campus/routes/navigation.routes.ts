import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { NavigationController } from '../controllers/navigation.controller';
import {
  CampusNodeSchema,
  type NavigationQueryDTO,
  NavigationQuerySchema,
  RouteResponseSchema,
} from '../models/dto/navigation.dto';

export function navigationRoutes(controller: NavigationController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    // Listado de puntos y bloques navegables del campus (RF-NAV-01)
    app.get(
      '/nodes',
      {
        schema: {
          tags: ['Navegación Espacial'],
          summary: 'Listar nodos cartográficos del campus universitario (RF-NAV-01)',
          response: {
            200: z.array(CampusNodeSchema),
            304: z.undefined().describe('Contenido vigente según ETag'),
          },
        },
      },
      controller.getNodes,
    );

    // Cálculo de ruta óptima entre dos bloques (RF-NAV-01)
    app.get<{ Querystring: NavigationQueryDTO }>(
      '/route',
      {
        schema: {
          tags: ['Navegación Espacial'],
          summary: 'Calcular ruta peatonal asistida entre bloques con distancia y tiempo estimado (RF-NAV-01)',
          querystring: NavigationQuerySchema,
          response: { 200: RouteResponseSchema },
        },
      },
      controller.getRoute,
    );
  };
}

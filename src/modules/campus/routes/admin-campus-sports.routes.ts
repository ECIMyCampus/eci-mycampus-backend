import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireCapabilities } from '../../../shared/security/auth.guard';
import type { AdminCampusController } from '../controllers/admin-campus.controller';
import {
  type CreateSportsFacilityDTO,
  CreateSportsFacilityRequestSchema,
  type UpdateSportsFacilityDTO,
  UpdateSportsFacilityRequestSchema,
} from '../models/dto/request/admin-campus.request.dto';
import { SportsFacilityResponseSchema } from '../models/dto/response/campus.response.dto';

export function adminCampusSportsRoutes(adminController: AdminCampusController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    const requireAdminCapability = requireCapabilities('ADMINISTRADOR');

    app.post<{ Body: CreateSportsFacilityDTO }>(
      '/sports',
      {
        schema: {
          tags: ['Administración de Campus'],
          summary: 'Crear escenario deportivo en el campus (MC-MAP-RF-05)',
          body: CreateSportsFacilityRequestSchema,
          response: {
            201: SportsFacilityResponseSchema,
            400: ErrorResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
            409: ErrorResponseSchema,
          },
        },
        preHandler: requireAdminCapability,
      },
      adminController.createSportsFacility,
    );

    app.patch<{ Params: { id: string }; Body: UpdateSportsFacilityDTO }>(
      '/sports/:id',
      {
        schema: {
          tags: ['Administración de Campus'],
          summary: 'Actualizar o activar/desactivar escenario deportivo del campus (MC-MAP-RF-05)',
          params: z.object({
            id: z.string().uuid('Identificador de escenario deportivo inválido.'),
          }),
          body: UpdateSportsFacilityRequestSchema,
          response: {
            200: SportsFacilityResponseSchema,
            400: ErrorResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
            404: ErrorResponseSchema,
            409: ErrorResponseSchema,
          },
        },
        preHandler: requireAdminCapability,
      },
      adminController.updateSportsFacility,
    );
  };
}

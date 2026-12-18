import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireCapabilities } from '../../../shared/security/auth.guard';
import type { AdminCampusController } from '../controllers/admin-campus.controller';
import type { CampusController } from '../controllers/campus.controller';
import { CampusApi } from '../controllers/docs/campus.api';
import {
  type CreateBuildingDTO,
  CreateBuildingRequestSchema,
  type CreatePlaceDTO,
  CreatePlaceRequestSchema,
  type CreateServiceDTO,
  CreateServiceRequestSchema,
  type UpdateBuildingDTO,
  UpdateBuildingRequestSchema,
  type UpdateBuildingStatusDTO,
  UpdateBuildingStatusRequestSchema,
  type UpdatePlaceDTO,
  UpdatePlaceRequestSchema,
  type UpdatePlaceStatusDTO,
  UpdatePlaceStatusRequestSchema,
  type UpdateServiceDTO,
  UpdateServiceRequestSchema,
} from '../models/dto/request/admin-campus.request.dto';
import type {
  BuildingParamsDTO,
  PlacesQueryDTO,
  ProgramsQueryDTO,
  ServicesQueryDTO,
} from '../models/dto/request/campus.request.dto';
import {
  BuildingResponseSchema,
  CampusPlaceResponseSchema,
  CampusServiceResponseSchema,
} from '../models/dto/response/campus.response.dto';

type ById = { Params: { id: string } };

export function campusRoutes(
  controller: CampusController,
  adminController?: AdminCampusController,
) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    // -------------------------------------------------------------------------
    // Public Campus Catalog (RF-MAP-01, RF-MAP-04, RF-LUG-01, RF-SRV-01, RF-FAC-01, RF-PRO-01)
    // -------------------------------------------------------------------------
    app.get('/buildings', { schema: CampusApi.getBuildings }, controller.getBuildings);
    app.get<{ Params: BuildingParamsDTO }>('/buildings/:id', { schema: CampusApi.getBuildingById }, controller.getBuildingById);
    app.get<{ Querystring: PlacesQueryDTO }>('/places', { schema: CampusApi.getPlaces }, controller.getPlaces);
    app.get<{ Querystring: ServicesQueryDTO }>('/services', { schema: CampusApi.getServices }, controller.getServices);
    app.get('/faculties', { schema: CampusApi.getFaculties }, controller.getFaculties);
    app.get<{ Querystring: ProgramsQueryDTO }>('/programs', { schema: CampusApi.getPrograms }, controller.getPrograms);
    app.get('/sports', { schema: CampusApi.getSportsFacilities }, controller.getSportsFacilities);

    // -------------------------------------------------------------------------
    // Campus Administration Console (RF-ADM-02A, RF-ADM-02B, RF-ADM-02C, RN-013, RN-020)
    // -------------------------------------------------------------------------
    if (adminController) {
      const requireAdminCapability = requireCapabilities('ADMINISTRADOR');

      // Buildings
      app.post<{ Body: CreateBuildingDTO }>(
        '/admin/buildings',
        {
          schema: {
            tags: ['Administración de Campus'],
            summary: 'Crear edificio en el campus (MC-MAP-RF-05, RF-ADM-02A)',
            body: CreateBuildingRequestSchema,
            response: { 201: BuildingResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema },
          },
          preHandler: requireAdminCapability,
        },
        adminController.createBuilding,
      );

      app.put<ById & { Body: UpdateBuildingDTO }>(
        '/admin/buildings/:id',
        {
          schema: {
            tags: ['Administración de Campus'],
            summary: 'Actualizar edificio (MC-MAP-RF-05, RF-ADM-02A)',
            params: z.object({ id: z.string() }),
            body: UpdateBuildingRequestSchema,
            response: { 200: BuildingResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema },
          },
          preHandler: requireAdminCapability,
        },
        adminController.updateBuilding,
      );

      app.patch<ById & { Body: UpdateBuildingStatusDTO }>(
        '/admin/buildings/:id/status',
        {
          schema: {
            tags: ['Administración de Campus'],
            summary: 'Activar o inactivar edificio con verificación RN-013',
            params: z.object({ id: z.string() }),
            body: UpdateBuildingStatusRequestSchema,
            response: { 200: BuildingResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema },
          },
          preHandler: requireAdminCapability,
        },
        adminController.setBuildingStatus,
      );

      // Places and classrooms
      app.post<{ Body: CreatePlaceDTO }>(
        '/admin/places',
        {
          schema: {
            tags: ['Administración de Campus'],
            summary: 'Crear aula o espacio con aforo físico RN-020 (RF-ADM-02B)',
            body: CreatePlaceRequestSchema,
            response: { 201: CampusPlaceResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema },
          },
          preHandler: requireAdminCapability,
        },
        adminController.createPlace,
      );

      app.put<ById & { Body: UpdatePlaceDTO }>(
        '/admin/places/:id',
        {
          schema: {
            tags: ['Administración de Campus'],
            summary: 'Actualizar aula o espacio físico',
            params: z.object({ id: z.string() }),
            body: UpdatePlaceRequestSchema,
            response: { 200: CampusPlaceResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema },
          },
          preHandler: requireAdminCapability,
        },
        adminController.updatePlace,
      );

      app.patch<ById & { Body: UpdatePlaceStatusDTO }>(
        '/admin/places/:id/status',
        {
          schema: {
            tags: ['Administración de Campus'],
            summary: 'Activar o inactivar aula o espacio físico con verificación RN-013',
            params: z.object({ id: z.string() }),
            body: UpdatePlaceStatusRequestSchema,
            response: { 200: CampusPlaceResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema },
          },
          preHandler: requireAdminCapability,
        },
        adminController.setPlaceStatus,
      );

      // University services
      app.post<{ Body: CreateServiceDTO }>(
        '/admin/services',
        {
          schema: {
            tags: ['Administración de Campus'],
            summary: 'Crear servicio esencial con horario de atención (RF-ADM-02C, RN-012)',
            body: CreateServiceRequestSchema,
            response: { 201: CampusServiceResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema },
          },
          preHandler: requireAdminCapability,
        },
        adminController.createService,
      );

      app.put<ById & { Body: UpdateServiceDTO }>(
        '/admin/services/:id',
        {
          schema: {
            tags: ['Administración de Campus'],
            summary: 'Actualizar servicio esencial',
            params: z.object({ id: z.string() }),
            body: UpdateServiceRequestSchema,
            response: { 200: CampusServiceResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema },
          },
          preHandler: requireAdminCapability,
        },
        adminController.updateService,
      );

      app.delete<ById>(
        '/admin/services/:id',
        {
          schema: {
            tags: ['Administración de Campus'],
            summary: 'Eliminar servicio esencial del campus',
            params: z.object({ id: z.string() }),
            response: {
              200: z.object({ message: z.string() }),
              401: ErrorResponseSchema,
              403: ErrorResponseSchema,
            },
          },
          preHandler: requireAdminCapability,
        },
        adminController.deleteService,
      );
    }
  };
}

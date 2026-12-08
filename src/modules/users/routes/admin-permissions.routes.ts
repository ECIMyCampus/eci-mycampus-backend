import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireCapabilities } from '../../../shared/security/auth.guard';
import type { AdminPermissionsController } from '../controllers/admin-permissions.controller';
import {
  type UpdateUserPermissionsRequestDTO,
  UpdateUserPermissionsRequestSchema,
  type UserPermissionsParamsDTO,
  UserPermissionsParamsSchema,
} from '../models/dto/request/user.request.dto';
import {
  UpdateUserPermissionsResponseSchema,
  UserPermissionsResponseSchema,
} from '../models/dto/response/user.response.dto';

const TAG = ['Administración de Permisos'];

const PERMISSION_ERRORS = {
  400: ErrorResponseSchema.describe('Identificador de usuario o etiqueta de capacidad inválida'),
  401: ErrorResponseSchema.describe('JWT ausente, inválido, expirado o sesión revocada'),
  403: ErrorResponseSchema.describe('Capacidad ADMINISTRADOR requerida'),
  404: ErrorResponseSchema.describe('Usuario no encontrado'),
  409: ErrorResponseSchema.describe('Conflicto con el último administrador activo o auto-revocación'),
};

export function adminPermissionsRoutes(controller: AdminPermissionsController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    const requireAdminCapability = requireCapabilities('ADMINISTRADOR');

    app.get<{ Params: UserPermissionsParamsDTO }>(
      '/:id/permissions',
      {
        schema: {
          tags: TAG,
          summary: 'Consultar afiliación y capacidades de un usuario',
          description:
            'Devuelve la afiliación base y el conjunto vigente de capacidades persistidas (`PUBLICADOR`, `APROBADOR`, `ADMINISTRADOR`) de la cuenta solicitada.',
          params: UserPermissionsParamsSchema,
          response: {
            200: UserPermissionsResponseSchema,
            400: PERMISSION_ERRORS[400],
            401: PERMISSION_ERRORS[401],
            403: PERMISSION_ERRORS[403],
            404: PERMISSION_ERRORS[404],
          },
        },
        preHandler: requireAdminCapability,
      },
      controller.getPermissions,
    );

    app.put<{ Params: UserPermissionsParamsDTO; Body: UpdateUserPermissionsRequestDTO }>(
      '/:id/permissions',
      {
        schema: {
          tags: TAG,
          summary: 'Actualizar capacidades persistidas de un usuario',
          description:
            'Reemplaza transaccionalmente las capacidades de la cuenta. Bloquea auto-revocación administrativa o dejar 0 administradores activos (409), revoca sesiones al retirar APROBADOR/ADMINISTRADOR (CI-08) y audita el cambio.',
          params: UserPermissionsParamsSchema,
          body: UpdateUserPermissionsRequestSchema,
          response: {
            200: UpdateUserPermissionsResponseSchema,
            400: PERMISSION_ERRORS[400],
            401: PERMISSION_ERRORS[401],
            403: PERMISSION_ERRORS[403],
            404: PERMISSION_ERRORS[404],
            409: PERMISSION_ERRORS[409],
          },
        },
        preHandler: requireAdminCapability,
      },
      controller.updatePermissions,
    );
  };
}

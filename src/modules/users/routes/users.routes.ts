import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireAuth, requireCapabilities } from '../../../shared/security/auth.guard';
import type { AdminUsersController } from '../controllers/admin-users.controller';
import type { UsersController } from '../controllers/users.controller';
import {
  type AdminUsersQueryDTO,
  AdminUsersQuerySchema,
  type ChangePasswordRequestDTO,
  ChangePasswordRequestSchema,
  type UpdateOrganizerStatusRequestDTO,
  UpdateOrganizerStatusRequestSchema,
  type UpdateProfileRequestDTO,
  UpdateProfileRequestSchema,
  type UpdateUserRoleRequestDTO,
  UpdateUserRoleRequestSchema,
  type UpdateUserStatusRequestDTO,
  UpdateUserStatusRequestSchema,
} from '../models/dto/request/user.request.dto';
import {
  MessageResponseSchema,
  PaginatedUsersResponseSchema,
  UserDataExportResponseSchema,
  UserDetailResponseSchema,
} from '../models/dto/response/user.response.dto';
import { z } from 'zod';

type ById = { Params: { id: string } };

export function usersRoutes(usersController: UsersController, adminController: AdminUsersController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    // Self-service profile management and Habeas Data routes (RF-USR-01, RF-USR-04, RF-USR-05)
    app.get(
      '/me',
      {
        schema: {
          tags: ['Usuarios'],
          summary: 'Consultar perfil del usuario autenticado',
          response: { 200: UserDetailResponseSchema },
        },
        preHandler: requireAuth,
      },
      usersController.getProfile,
    );

    app.patch<{ Body: UpdateProfileRequestDTO }>(
      '/me',
      {
        schema: {
          tags: ['Usuarios'],
          summary: 'Actualizar perfil y temas de afinidad (alias canónico SRS)',
          body: UpdateProfileRequestSchema,
          response: { 200: UserDetailResponseSchema },
        },
        preHandler: requireAuth,
      },
      usersController.updateProfile,
    );

    app.patch<{ Body: UpdateProfileRequestDTO }>(
      '/me/profile',
      {
        schema: {
          tags: ['Usuarios'],
          summary: 'Actualizar perfil y temas de afinidad',
          body: UpdateProfileRequestSchema,
          response: { 200: UserDetailResponseSchema },
        },
        preHandler: requireAuth,
      },
      usersController.updateProfile,
    );

    app.put(
      '/me/photo',
      {
        schema: {
          tags: ['Usuarios'],
          summary: 'Cargar o actualizar foto de perfil (máximo 2 MB, JPG/PNG/WebP)',
          response: {
            200: UserDetailResponseSchema,
            400: ErrorResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
            413: ErrorResponseSchema,
            502: ErrorResponseSchema,
          },
        },
        preHandler: requireAuth,
      },
      usersController.uploadProfilePhoto,
    );

    app.delete(
      '/me/photo',
      {
        schema: {
          tags: ['Usuarios'],
          summary: 'Eliminar foto de perfil personalizada',
          response: {
            204: z.undefined().describe('Foto de perfil eliminada sin contenido'),
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
            404: ErrorResponseSchema,
          },
        },
        preHandler: requireAuth,
      },
      usersController.deleteProfilePhoto,
    );

    app.patch<{ Body: ChangePasswordRequestDTO }>(
      '/me/password',
      {
        schema: {
          tags: ['Usuarios'],
          summary: 'Cambiar contraseña en sesión',
          body: ChangePasswordRequestSchema,
          response: { 200: MessageResponseSchema, 403: ErrorResponseSchema },
        },
        preHandler: requireAuth,
      },
      usersController.changePassword,
    );

    app.get(
      '/me/data',
      {
        schema: {
          tags: ['Usuarios'],
          deprecated: true,
          summary: 'Exportar datos personales propios (Excepción transitoria §3.3 — obsoleto)',
          description:
            'Ruta transitoria protegida por compatibilidad con el cliente web congelado (§3.3). Expone únicamente datos propios del titular autenticado sin PII de terceros, emite Deprecation: true, aplica límite estricto y registra DATA_EXPORT_SELF_DEPRECATED. El canal canónico es GET /api/v1/admin/users/:id/data-export.',
          response: {
            200: UserDataExportResponseSchema,
            401: ErrorResponseSchema,
            429: ErrorResponseSchema,
          },
        },
        preHandler: requireAuth,
      },
      usersController.exportUserData,
    );

    // Administrative user routes (MC-ADM-RF-01, RF-ADM-01, RF-ADM-03, RN-022)
    const requireAdminCapability = requireCapabilities('ADMINISTRADOR');

    app.get<{ Querystring: AdminUsersQueryDTO }>(
      '/admin',
      {
        schema: {
          tags: ['Administración de Usuarios'],
          summary: 'Listar y filtrar usuarios del sistema',
          querystring: AdminUsersQuerySchema,
          response: {
            200: PaginatedUsersResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
          },
        },
        preHandler: requireAdminCapability,
      },
      adminController.listUsers,
    );

    app.get<ById>(
      '/admin/:id',
      {
        schema: {
          tags: ['Administración de Usuarios'],
          summary: 'Consultar detalle de usuario por ID',
          params: z.object({ id: z.string() }),
          response: {
            200: UserDetailResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
          },
        },
        preHandler: requireAdminCapability,
      },
      adminController.getUserById,
    );

    app.patch<ById & { Body: UpdateUserRoleRequestDTO }>(
      '/admin/:id/role',
      {
        schema: {
          tags: ['Administración de Usuarios'],
          summary: 'Asignar rol institucional al usuario',
          params: z.object({ id: z.string() }),
          body: UpdateUserRoleRequestSchema,
          response: {
            200: UserDetailResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
          },
        },
        preHandler: requireAdminCapability,
      },
      adminController.updateUserRole,
    );

    app.patch<ById & { Body: UpdateUserStatusRequestDTO }>(
      '/admin/:id/status',
      {
        schema: {
          tags: ['Administración de Usuarios'],
          summary: 'Activar o suspender usuario (ejecuta saneamiento RN-022 al suspender)',
          params: z.object({ id: z.string() }),
          body: UpdateUserStatusRequestSchema,
          response: {
            200: UserDetailResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
          },
        },
        preHandler: requireAdminCapability,
      },
      adminController.updateUserStatus,
    );

    app.patch<ById & { Body: UpdateOrganizerStatusRequestDTO }>(
      '/admin/:id/organizer',
      {
        schema: {
          tags: ['Administración de Usuarios'],
          summary: 'Conceder o revocar permisos de organizador oficial (publicación directa)',
          params: z.object({ id: z.string() }),
          body: UpdateOrganizerStatusRequestSchema,
          response: {
            200: UserDetailResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
          },
        },
        preHandler: requireAdminCapability,
      },
      adminController.updateOrganizerStatus,
    );
  };
}

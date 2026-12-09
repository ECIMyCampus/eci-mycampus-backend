import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireCapabilities } from '../../../shared/security/auth.guard';
import type { AdminArcoController } from '../controllers/admin-arco.controller';
import {
  type AdminDataExportQueryDTO,
  AdminDataExportQuerySchema,
  type AdminUserIdParamsDTO,
  AdminUserIdParamsSchema,
  type AnonymizeUserRequestDTO,
  AnonymizeUserRequestSchema,
} from '../models/dto/request/user.request.dto';
import {
  AdminUserDataExportResponseSchema,
  AnonymizeUserResponseSchema,
} from '../models/dto/response/user.response.dto';

const TAG = ['Administración ARCO / Protección de Datos'];

const ARCO_ERRORS = {
  400: ErrorResponseSchema.describe('Identificador de persona, ticketReference o carga de anonimización inválidos'),
  401: ErrorResponseSchema.describe('JWT ausente, inválido, expirado o sesión revocada'),
  403: ErrorResponseSchema.describe('Capacidad ADMINISTRADOR requerida'),
  404: ErrorResponseSchema.describe('Persona titular u organizador sustituto no encontrado'),
  409: ErrorResponseSchema.describe(
    'Conflicto: auto-anonimización, último administrador activo, cuenta ya anonimizada o eventos futuros sin sustituto válido',
  ),
  429: ErrorResponseSchema.describe('Límite administrativo de tasa excedido (máx. 60 req/min)'),
};

export function adminArcoRoutes(controller: AdminArcoController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    const requireAdminCapability = requireCapabilities('ADMINISTRADOR');

    app.get<{ Params: AdminUserIdParamsDTO; Querystring: AdminDataExportQueryDTO }>(
      '/:id/data-export',
      {
        schema: {
          tags: TAG,
          summary: 'Exportar datos personales del titular por administración (Ley 1581 Art. 14 / MC-USR-RF-02)',
          description:
            'Exclusivo ADMINISTRADOR. Retorna archivo JSON portable con registros propios en ISO 8601 UTC excluyendo secretos y PII de terceros, y registra DATA_EXPORT_ADMIN en auditoría.',
          params: AdminUserIdParamsSchema,
          querystring: AdminDataExportQuerySchema,
          response: {
            200: AdminUserDataExportResponseSchema,
            400: ARCO_ERRORS[400],
            401: ARCO_ERRORS[401],
            403: ARCO_ERRORS[403],
            404: ARCO_ERRORS[404],
            429: ARCO_ERRORS[429],
          },
        },
        preHandler: requireAdminCapability,
      },
      controller.exportUserData,
    );

    app.delete<{ Params: AdminUserIdParamsDTO; Body: AnonymizeUserRequestDTO }>(
      '/:id/anonymize',
      {
        schema: {
          tags: TAG,
          summary: 'Anonimizar irreversiblemente cuenta de persona titular (Ley 1581 Art. 15 / MC-USR-RF-04)',
          description:
            'Exclusivo ADMINISTRADOR. En transacción ACID borra/anonimiza PII y foto, revoca sesiones, cancela inscripciones futuras liberando cupos, transfiere eventos futuros activos si se provee sustituto válido y audita USER_ANONYMIZED sin PII.',
          params: AdminUserIdParamsSchema,
          body: AnonymizeUserRequestSchema,
          response: {
            200: AnonymizeUserResponseSchema,
            400: ARCO_ERRORS[400],
            401: ARCO_ERRORS[401],
            403: ARCO_ERRORS[403],
            404: ARCO_ERRORS[404],
            409: ARCO_ERRORS[409],
            429: ARCO_ERRORS[429],
          },
        },
        preHandler: requireAdminCapability,
      },
      controller.anonymizeUser,
    );
  };
}

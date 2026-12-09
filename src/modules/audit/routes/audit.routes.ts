import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireCapabilities } from '../../../shared/security/auth.guard';
import type { AuditController } from '../controllers/audit.controller';
import { type AuditQueryDTO, AuditQuerySchema } from '../models/dto/request/audit.request.dto';
import { PaginatedAuditLogsResponseSchema } from '../models/dto/response/audit.response.dto';

export function auditRoutes(controller: AuditController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    app.get<{ Querystring: AuditQueryDTO }>(
      '/',
      {
        schema: {
          tags: ['Auditoría'],
          summary: 'Consultar y filtrar registros inmutables de auditoría (MC-ADM-RF-04, RF-AUD-01)',
          querystring: AuditQuerySchema,
          response: {
            200: PaginatedAuditLogsResponseSchema,
            400: ErrorResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
          },
        },
        preHandler: requireCapabilities('ADMINISTRADOR'),
      },
      controller.listLogs,
    );
  };
}

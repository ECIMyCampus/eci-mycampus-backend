import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireCapabilities } from '../../../shared/security/auth.guard';
import type { ModerationController } from '../controllers/moderation.controller';
import {
  type PendingProposalsQueryDTO,
  PendingProposalsQuerySchema,
  type RejectProposalRequestDTO,
  RejectProposalRequestSchema,
  type ReportsQueryDTO,
  ReportsQuerySchema,
  type ResolveReportRequestDTO,
  ResolveReportRequestSchema,
} from '../models/dto/request/moderation.request.dto';
import {
  ModerationProposalResponseSchema,
  ModerationReportResponseSchema,
  ModerationSummaryResponseSchema,
} from '../models/dto/response/moderation.response.dto';

type ById = { Params: { id: string } };
const MODERATION_ERRORS = {
  401: ErrorResponseSchema,
  403: ErrorResponseSchema,
} as const;

export function moderationRoutes(controller: ModerationController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    const requireApprover = requireCapabilities('APROBADOR');

    // Resumen y contadores
    app.get(
      '/summary',
      {
        schema: {
          tags: ['Moderación'],
          summary: 'Resumen de propuestas y denuncias pendientes',
          response: { 200: ModerationSummaryResponseSchema, ...MODERATION_ERRORS },
        },
        preHandler: requireApprover,
      },
      controller.getSummary,
    );

    // Bandeja de propuestas (RF-APR-01, RF-APR-02, RF-APR-03)
    app.get<{ Querystring: PendingProposalsQueryDTO }>(
      '/proposals',
      {
        schema: {
          tags: ['Moderación'],
          summary: 'Bandeja de propuestas pendientes de moderación (RF-APR-01)',
          querystring: PendingProposalsQuerySchema,
          response: { 200: z.array(ModerationProposalResponseSchema), ...MODERATION_ERRORS },
        },
        preHandler: requireApprover,
      },
      controller.getPendingProposals,
    );

    app.get<ById>(
      '/proposals/:id',
      {
        schema: {
          tags: ['Moderación'],
          summary: 'Detalle de propuesta de evento',
          params: z.object({ id: z.string() }),
          response: {
            200: ModerationProposalResponseSchema,
            404: ErrorResponseSchema,
            ...MODERATION_ERRORS,
          },
        },
        preHandler: requireApprover,
      },
      controller.getProposalById,
    );

    app.post<ById>(
      '/proposals/:id/approve',
      {
        schema: {
          tags: ['Moderación'],
          summary: 'Aprobar propuesta y publicar en el Radar (RF-APR-02, RF-APR-03)',
          params: z.object({ id: z.string() }),
          response: {
            200: z.object({ message: z.string() }),
            400: ErrorResponseSchema,
            404: ErrorResponseSchema,
            409: ErrorResponseSchema,
            422: ErrorResponseSchema,
            ...MODERATION_ERRORS,
          },
        },
        preHandler: requireApprover,
      },
      controller.approveProposal,
    );

    app.post<ById & { Body: RejectProposalRequestDTO }>(
      '/proposals/:id/reject',
      {
        schema: {
          tags: ['Moderación'],
          summary: 'Rechazar propuesta con motivo justificado obligatorio (RF-APR-02)',
          params: z.object({ id: z.string() }),
          body: RejectProposalRequestSchema,
          response: {
            200: z.object({ message: z.string() }),
            400: ErrorResponseSchema,
            404: ErrorResponseSchema,
            409: ErrorResponseSchema,
            ...MODERATION_ERRORS,
          },
        },
        preHandler: requireApprover,
      },
      controller.rejectProposal,
    );

    // Consola de denuncias y reportes ciudadanos (RF-REP-01, RF-REP-02, RN-010)
    app.get<{ Querystring: ReportsQueryDTO }>(
      '/reports',
      {
        schema: {
          tags: ['Moderación'],
          summary: 'Listar reportes ciudadanos de contenido inapropiado (RF-REP-01)',
          querystring: ReportsQuerySchema,
          response: { 200: z.array(ModerationReportResponseSchema), ...MODERATION_ERRORS },
        },
        preHandler: requireApprover,
      },
      controller.getReports,
    );

    app.get<ById>(
      '/reports/:id',
      {
        schema: {
          tags: ['Moderación'],
          summary: 'Detalle de denuncia ciudadana',
          params: z.object({ id: z.string() }),
          response: {
            200: ModerationReportResponseSchema,
            404: ErrorResponseSchema,
            ...MODERATION_ERRORS,
          },
        },
        preHandler: requireApprover,
      },
      controller.getReportById,
    );

    app.post<ById & { Body: ResolveReportRequestDTO }>(
      '/reports/:id/resolve',
      {
        schema: {
          tags: ['Moderación'],
          summary: 'Resolver denuncia: desestimación o baja definitiva del evento (RF-REP-02, RN-019)',
          params: z.object({ id: z.string() }),
          body: ResolveReportRequestSchema,
          response: {
            200: z.object({ message: z.string() }),
            400: ErrorResponseSchema,
            404: ErrorResponseSchema,
            409: ErrorResponseSchema,
            ...MODERATION_ERRORS,
          },
        },
        preHandler: requireApprover,
      },
      controller.resolveReport,
    );
  };
}

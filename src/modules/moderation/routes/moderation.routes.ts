import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireRoles } from '../../../shared/security/auth.guard';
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

const MODERATION_ROLES = ['MODERADOR', 'ADMIN'] as const;
type ById = { Params: { id: string } };

export function moderationRoutes(controller: ModerationController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    // Resumen y contadores
    app.get(
      '/summary',
      {
        schema: {
          tags: ['Moderación'],
          summary: 'Resumen de propuestas y denuncias pendientes',
          response: { 200: ModerationSummaryResponseSchema },
        },
        preHandler: requireRoles(...MODERATION_ROLES),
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
          response: { 200: z.array(ModerationProposalResponseSchema) },
        },
        preHandler: requireRoles(...MODERATION_ROLES),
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
          response: { 200: ModerationProposalResponseSchema },
        },
        preHandler: requireRoles(...MODERATION_ROLES),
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
          response: { 200: z.object({ message: z.string() }) },
        },
        preHandler: requireRoles(...MODERATION_ROLES),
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
          response: { 200: z.object({ message: z.string() }) },
        },
        preHandler: requireRoles(...MODERATION_ROLES),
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
          response: { 200: z.array(ModerationReportResponseSchema) },
        },
        preHandler: requireRoles(...MODERATION_ROLES),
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
          response: { 200: ModerationReportResponseSchema },
        },
        preHandler: requireRoles(...MODERATION_ROLES),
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
          response: { 200: z.object({ message: z.string() }) },
        },
        preHandler: requireRoles(...MODERATION_ROLES),
      },
      controller.resolveReport,
    );
  };
}

import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type {
  PendingProposalsQueryDTO,
  RejectProposalRequestDTO,
  ReportsQueryDTO,
  ResolveReportRequestDTO,
  SetEventFeaturedRequestDTO,
} from '../models/dto/request/moderation.request.dto';
import type { IModerationService } from '../services/moderation.service';

interface IdParam {
  id: string;
}

export class ModerationController {
  constructor(private readonly moderationService: IModerationService) {}

  getSummary = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = currentActor(request);
    const summary = await this.moderationService.getSummary(actor);
    return reply.status(200).send(summary);
  };

  getPendingProposals = async (
    request: FastifyRequest<{ Querystring: PendingProposalsQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    if (this.moderationService.getPendingProposalsPage) {
      const page = await this.moderationService.getPendingProposalsPage(request.query, actor);
      return reply.header('x-total-count', String(page.total)).status(200).send(page.items);
    }
    const proposals = await this.moderationService.getPendingProposals(request.query, actor);
    return reply.status(200).send(proposals);
  };

  getProposalById = async (
    request: FastifyRequest<{ Params: IdParam }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const proposal = await this.moderationService.getProposalById(request.params.id, actor);
    return reply.status(200).send(proposal);
  };

  approveProposal = async (
    request: FastifyRequest<{ Params: IdParam }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    await this.moderationService.approveProposal(request.params.id, actor, request.ip);
    return reply.status(200).send({ message: 'Propuesta de evento aprobada exitosamente y publicada en el Radar.' });
  };

  rejectProposal = async (
    request: FastifyRequest<{ Params: IdParam; Body: RejectProposalRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    await this.moderationService.rejectProposal(request.params.id, request.body.reason, actor, request.ip);
    return reply.status(200).send({ message: 'Propuesta rechazada formalmente y organizador notificado.' });
  };

  getReports = async (
    request: FastifyRequest<{ Querystring: ReportsQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const reports = await this.moderationService.getReports(request.query, actor);
    return reply.status(200).send(reports);
  };

  getReportById = async (
    request: FastifyRequest<{ Params: IdParam }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const report = await this.moderationService.getReportById(request.params.id, actor);
    return reply.status(200).send(report);
  };

  resolveReport = async (
    request: FastifyRequest<{ Params: IdParam; Body: ResolveReportRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    await this.moderationService.resolveReport(request.params.id, request.body, actor, request.ip);
    return reply.status(200).send({ message: 'Denuncia procesada y dictamen registrado correctamente.' });
  };

  setEventFeatured = async (
    request: FastifyRequest<{ Params: IdParam; Body: SetEventFeaturedRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const result = await this.moderationService.setEventFeatured(
      request.params.id,
      request.body.featured,
      actor,
      request.ip,
    );
    return reply.status(200).send(result);
  };
}

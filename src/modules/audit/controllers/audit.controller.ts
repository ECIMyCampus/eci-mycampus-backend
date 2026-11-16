import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuditQueryDTO } from '../models/dto/request/audit.request.dto';
import type { IAuditService } from '../services/audit.service';

export class AuditController {
  constructor(private readonly auditService: IAuditService) {}

  listLogs = async (
    request: FastifyRequest<{ Querystring: AuditQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const paginated = await this.auditService.listLogs(request.query);
    return reply.status(200).send(paginated);
  };
}

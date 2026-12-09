import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type {
  AdminDataExportQueryDTO,
  AdminUserIdParamsDTO,
  AnonymizeUserRequestDTO,
} from '../models/dto/request/user.request.dto';
import type { IUsersService } from '../services/users.service';

export class AdminArcoController {
  constructor(private readonly usersService: IUsersService) {}

  exportUserData = async (
    request: FastifyRequest<{ Params: AdminUserIdParamsDTO; Querystring: AdminDataExportQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const data = await this.usersService.exportUserDataByAdmin(
      request.params.id,
      request.query,
      actor,
      request.ip,
    );
    return reply
      .status(200)
      .header('Content-Disposition', `attachment; filename="user-${request.params.id}-data-export.json"`)
      .header('Cache-Control', 'private, no-store')
      .send(data);
  };

  anonymizeUser = async (
    request: FastifyRequest<{ Params: AdminUserIdParamsDTO; Body: AnonymizeUserRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const result = await this.usersService.anonymizeUserByAdmin(
      request.params.id,
      request.body,
      actor,
      request.ip,
    );
    return reply.status(200).send(result);
  };
}

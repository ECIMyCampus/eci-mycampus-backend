import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type {
  UpdateUserPermissionsRequestDTO,
  UserPermissionsParamsDTO,
} from '../models/dto/request/user.request.dto';
import type { IUsersService } from '../services/users.service';

export class AdminPermissionsController {
  constructor(private readonly usersService: IUsersService) {}

  getPermissions = async (request: FastifyRequest<{ Params: UserPermissionsParamsDTO }>, reply: FastifyReply) => {
    const actor = currentActor(request);
    const permissions = await this.usersService.getUserPermissions(request.params.id, actor);
    return reply.status(200).send(permissions);
  };

  updatePermissions = async (
    request: FastifyRequest<{ Params: UserPermissionsParamsDTO; Body: UpdateUserPermissionsRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const updated = await this.usersService.updateUserPermissions(
      request.params.id,
      request.body,
      actor,
      request.ip,
    );
    return reply.status(200).send(updated);
  };
}

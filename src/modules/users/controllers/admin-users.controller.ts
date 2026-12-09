import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type {
  AdminUsersQueryDTO,
  UpdateOrganizerStatusRequestDTO,
  UpdateUserRoleRequestDTO,
  UpdateUserStatusRequestDTO,
} from '../models/dto/request/user.request.dto';
import type { IUsersService } from '../services/users.service';

type ById = { Params: { id: string } };

export class AdminUsersController {
  constructor(private readonly usersService: IUsersService) {}

  listUsers = async (
    request: FastifyRequest<{ Querystring: AdminUsersQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const paginated = await this.usersService.listUsers(request.query, actor);
    return reply.status(200).send(paginated);
  };

  getUserById = async (request: FastifyRequest<ById>, reply: FastifyReply) => {
    const actor = currentActor(request);
    const user = await this.usersService.getUserById(request.params.id, actor);
    return reply.status(200).send(user);
  };

  updateUserRole = async (
    request: FastifyRequest<ById & { Body: UpdateUserRoleRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const updated = await this.usersService.updateUserRole(
      request.params.id,
      request.body,
      actor,
      request.ip,
    );
    return reply.status(200).send(updated);
  };

  updateUserStatus = async (
    request: FastifyRequest<ById & { Body: UpdateUserStatusRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const updated = await this.usersService.updateUserStatus(
      request.params.id,
      request.body,
      actor,
      request.ip,
    );
    return reply.status(200).send(updated);
  };

  updateOrganizerStatus = async (
    request: FastifyRequest<ById & { Body: UpdateOrganizerStatusRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const updated = await this.usersService.updateOrganizerStatus(
      request.params.id,
      request.body,
      actor,
      request.ip,
    );
    return reply.status(200).send(updated);
  };
}

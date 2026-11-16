import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type {
  ChangePasswordRequestDTO,
  UpdateProfileRequestDTO,
} from '../models/dto/request/user.request.dto';
import type { IUsersService } from '../services/users.service';

export class UsersController {
  constructor(private readonly usersService: IUsersService) {}

  getProfile = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = currentActor(request);
    const profile = await this.usersService.getProfile(actor.id);
    return reply.status(200).send(profile);
  };

  updateProfile = async (
    request: FastifyRequest<{ Body: UpdateProfileRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const updated = await this.usersService.updateProfile(actor.id, request.body, request.ip);
    return reply.status(200).send(updated);
  };

  changePassword = async (
    request: FastifyRequest<{ Body: ChangePasswordRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    await this.usersService.changePassword(actor.id, request.body, request.ip);
    return reply.status(200).send({ message: 'Contraseña actualizada exitosamente.' });
  };

  exportUserData = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = currentActor(request);
    const data = await this.usersService.exportUserData(actor.id, request.ip);
    return reply.status(200).send(data);
  };

  deleteUserData = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = currentActor(request);
    await this.usersService.deleteUserData(actor.id, request.ip);
    return reply.status(200).send({
      message: 'Sus datos han sido anonimizados y su cuenta ha sido desactivada conforme a la Ley de Habeas Data.',
    });
  };
}

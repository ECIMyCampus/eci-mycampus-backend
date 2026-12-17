import type { FastifyReply, FastifyRequest } from 'fastify';
import { MAX_PROFILE_PHOTO_BYTES } from '../../../shared/application/blob-storage';
import { readSingleMultipartImage } from '../../../shared/http/multipart';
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

  uploadProfilePhoto = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = currentActor(request);
    const uploaded = await readSingleMultipartImage(request, {
      maxBytes: MAX_PROFILE_PHOTO_BYTES,
      maxBytesLabel: '2 MB',
      allowedFileFieldNames: ['file', 'photo', 'avatar', 'image'],
      allowedTextFieldNames: [],
    });
    const updated = await this.usersService.uploadProfilePhoto(
      actor.id,
      { buffer: uploaded.buffer, declaredMimeType: uploaded.declaredMimeType },
      request.ip,
    );
    return reply.status(200).send(updated);
  };

  deleteProfilePhoto = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = currentActor(request);
    await this.usersService.deleteProfilePhoto(actor.id, request.ip);
    return reply.status(204).send();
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
    return reply
      .status(200)
      .header('Deprecation', 'true')
      .header('Cache-Control', 'private, no-store')
      .send(data);
  };
}

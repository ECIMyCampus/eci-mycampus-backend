import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type { ScanCheckinRequestDTO } from '../models/dto/checkin.dto';
import type { ICheckinService } from '../services/checkin.service';

interface RegIdParam {
  registrationId: string;
}

export class CheckinController {
  constructor(private readonly checkinService: ICheckinService) {}

  getCredential = async (
    request: FastifyRequest<{ Params: RegIdParam }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const result = await this.checkinService.generateCredential(request.params.registrationId, actor.id);
    return reply.status(200).send(result);
  };

  scanCheckin = async (
    request: FastifyRequest<{ Body: ScanCheckinRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const result = await this.checkinService.scanAndCheckin(
      request.body.token,
      { id: actor.id, permissions: actor.permissions },
      request.ip,
    );
    return reply.status(200).send(result);
  };
}

import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type {
  EventIdParamDTO,
  ItineraryQueryDTO,
} from '../models/dto/request/registration.request.dto';
import type { IRegistrationsService } from '../services/registrations.service';

export class RegistrationsController {
  constructor(private readonly registrationsService: IRegistrationsService) {}

  reserveSeat = async (
    request: FastifyRequest<{ Params: EventIdParamDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const result = await this.registrationsService.reserveSeat(request.params.id, {
      id: actor.id,
      email: actor.email,
      facultyId: actor.facultyId,
    });
    return reply.status(201).send(result);
  };

  cancelRegistration = async (
    request: FastifyRequest<{ Params: EventIdParamDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    await this.registrationsService.cancelRegistration(request.params.id, {
      id: actor.id,
      email: actor.email,
      facultyId: actor.facultyId,
    });
    return reply.status(200).send({ message: 'Inscripción cancelada y cupo liberado exitosamente.' });
  };

  getUserItinerary = async (
    request: FastifyRequest<{ Querystring: ItineraryQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const result = await this.registrationsService.getUserItinerary(actor.id, request.query.status);
    return reply.status(200).send(result);
  };

  addFavorite = async (
    request: FastifyRequest<{ Params: EventIdParamDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    await this.registrationsService.addFavorite(request.params.id, actor.id);
    return reply.status(200).send({ message: 'Evento guardado en favoritos exitosamente.' });
  };

  removeFavorite = async (
    request: FastifyRequest<{ Params: EventIdParamDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    await this.registrationsService.removeFavorite(request.params.id, actor.id);
    return reply.status(200).send({ message: 'Evento removido de favoritos exitosamente.' });
  };

  getUserFavorites = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = currentActor(request);
    const result = await this.registrationsService.getUserFavorites(actor.id);
    return reply.status(200).send(result);
  };

  getAttendees = async (
    request: FastifyRequest<{ Params: EventIdParamDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const result = await this.registrationsService.getAttendees(request.params.id, actor.id);
    return reply.status(200).send(result);
  };

  exportAttendeesCsv = async (
    request: FastifyRequest<{ Params: EventIdParamDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const { filename, csv } = await this.registrationsService.exportAttendeesCsv(
      request.params.id,
      actor.id,
      request.ip,
    );
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .status(200)
      .send(csv);
  };
}

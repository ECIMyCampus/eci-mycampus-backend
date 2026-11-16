import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type { EventMapper } from '../mappers/event.mapper';
import type { EventStatus } from '../models/domain/enums';
import type { IEventsService } from '../services/events.service';

export class OrganizerEventsController {
  constructor(
    private readonly eventsService: IEventsService,
    private readonly mapper: EventMapper,
  ) {}

  getMyEvents = async (
    request: FastifyRequest<{ Querystring: { status?: EventStatus } }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const events = await this.eventsService.getOrganizerEvents(actor.id, request.query.status);
    const now = new Date();
    return reply.status(200).send(events.map((e) => this.mapper.toResponse(e, now)));
  };
}

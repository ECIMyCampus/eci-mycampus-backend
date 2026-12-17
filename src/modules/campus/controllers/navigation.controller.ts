import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendWithPublicEtag } from '../../../shared/http/etag';
import type { NavigationQueryDTO } from '../models/dto/navigation.dto';
import type { INavigationService } from '../services/navigation.service';

export class NavigationController {
  constructor(private readonly navigationService: INavigationService) {}

  getNodes = async (request: FastifyRequest, reply: FastifyReply) => {
    const nodes = await this.navigationService.getCampusNodes();
    return sendWithPublicEtag(request, reply, nodes);
  };

  getRoute = async (
    request: FastifyRequest<{ Querystring: NavigationQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const route = await this.navigationService.calculateRoute(request.query);
    return reply.status(200).send(route);
  };
}

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { NavigationQueryDTO } from '../models/dto/navigation.dto';
import type { INavigationService } from '../services/navigation.service';

export class NavigationController {
  constructor(private readonly navigationService: INavigationService) {}

  getNodes = async (_request: FastifyRequest, reply: FastifyReply) => {
    const nodes = await this.navigationService.getCampusNodes();
    return reply.status(200).send(nodes);
  };

  getRoute = async (
    request: FastifyRequest<{ Querystring: NavigationQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const route = await this.navigationService.calculateRoute(request.query);
    return reply.status(200).send(route);
  };
}

import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type { INotificationsService } from '../services/notifications.service';

interface IdParam {
  id: string;
}

export class NotificationsController {
  constructor(private readonly notificationsService: INotificationsService) {}

  getMyNotifications = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = currentActor(request);
    const result = await this.notificationsService.getUserNotifications(actor.id);
    return reply.status(200).send(result);
  };

  markAsRead = async (
    request: FastifyRequest<{ Params: IdParam }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    await this.notificationsService.markAsRead(request.params.id, actor.id);
    return reply.status(200).send({ message: 'Notificación marcada como leída.' });
  };

  markAllAsRead = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = currentActor(request);
    const { updatedCount } = await this.notificationsService.markAllAsRead(actor.id);
    return reply.status(200).send({ message: `${updatedCount} notificaciones marcadas como leídas.` });
  };
}

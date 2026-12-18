import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAuth } from '../../../shared/security/auth.guard';
import type { NotificationsController } from '../controllers/notifications.controller';
import { NotificationSummaryResponseSchema } from '../models/dto/response/notification.response.dto';

export function notificationsRoutes(controller: NotificationsController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    // Authenticated user interactive notification center (RF-NOT-01)
    app.get(
      '/',
      {
        schema: {
          tags: ['Notificaciones'],
          summary: 'Listar notificaciones del usuario autenticado con conteo de no leídas (RF-NOT-01)',
          response: { 200: NotificationSummaryResponseSchema },
        },
        preHandler: requireAuth,
      },
      controller.getMyNotifications,
    );

    // Mark all pending notifications as read
    app.patch(
      '/read-all',
      {
        schema: {
          tags: ['Notificaciones'],
          summary: 'Marcar todas las notificaciones pendientes como leídas (RF-NOT-02)',
          response: { 200: z.object({ message: z.string() }) },
        },
        preHandler: requireAuth,
      },
      controller.markAllAsRead,
    );

    // Mark a single notification as read (RF-NOT-02)
    app.patch<{ Params: { id: string } }>(
      '/:id/read',
      {
        schema: {
          tags: ['Notificaciones'],
          summary: 'Marcar notificación como leída (RF-NOT-02)',
          params: z.object({ id: z.string().uuid() }),
          response: { 200: z.object({ message: z.string() }) },
        },
        preHandler: requireAuth,
      },
      controller.markAsRead,
    );
  };
}

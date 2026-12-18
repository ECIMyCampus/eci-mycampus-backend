import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireAuth } from '../../../shared/security/auth.guard';
import type { CheckinController } from '../controllers/checkin.controller';
import {
  QrCredentialResponseSchema,
  ScanCheckinRequestSchema,
  ScanCheckinResponseSchema,
} from '../models/dto/checkin.dto';

export function checkinRoutes(controller: CheckinController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    // Issue signed QR credential exclusively to registration owner (MC-CHK-RF-01)
    app.get<{ Params: { registrationId: string } }>(
      '/credential/:registrationId',
      {
        schema: {
          tags: ['Check-in QR'],
          summary: 'Obtener credencial de acceso con código QR seguro firmado (MC-CHK-RF-01)',
          params: z.object({ registrationId: z.string().uuid() }),
          response: {
            200: QrCredentialResponseSchema,
            401: ErrorResponseSchema,
            404: ErrorResponseSchema,
            409: ErrorResponseSchema,
          },
        },
        preHandler: requireAuth,
      },
      controller.getCredential,
    );

    // Online QR scan and validation by event organizer or APROBADOR (MC-CHK-RF-02)
    app.post<{ Body: { token: string } }>(
      '/scan',
      {
        schema: {
          tags: ['Check-in QR'],
          summary: 'Escanear credencial QR y registrar asistencia en ventana [-1 h, +4 h] (MC-CHK-RF-02)',
          body: ScanCheckinRequestSchema,
          response: {
            200: ScanCheckinResponseSchema,
            400: ErrorResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
            404: ErrorResponseSchema,
            409: ErrorResponseSchema,
            422: ErrorResponseSchema,
          },
        },
        preHandler: requireAuth,
      },
      controller.scanCheckin,
    );
  };
}

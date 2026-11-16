import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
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

    // Emisión de credencial QR segura para el asistente (RF-QRA-01)
    app.get<{ Params: { registrationId: string } }>(
      '/credential/:registrationId',
      {
        schema: {
          tags: ['Check-in QR'],
          summary: 'Obtener credencial de acceso con código QR seguro firmado (RF-QRA-01)',
          params: z.object({ registrationId: z.string().uuid() }),
          response: { 200: QrCredentialResponseSchema },
        },
        preHandler: requireAuth,
      },
      controller.getCredential,
    );

    // Escaneo y validación en tiempo real por el organizador (RF-QRA-02)
    app.post<{ Body: { token: string } }>(
      '/scan',
      {
        schema: {
          tags: ['Check-in QR'],
          summary: 'Escanear credencial QR y registrar asistencia en tiempo real (RF-QRA-02)',
          body: ScanCheckinRequestSchema,
          response: { 200: ScanCheckinResponseSchema },
        },
        preHandler: requireAuth,
      },
      controller.scanCheckin,
    );
  };
}

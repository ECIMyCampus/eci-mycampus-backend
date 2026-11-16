import { z } from 'zod';

export const EventIdParamSchema = z.object({
  id: z.string().uuid(),
});

export type EventIdParamDTO = z.infer<typeof EventIdParamSchema>;

export const ItineraryQuerySchema = z.object({
  status: z.enum(['CONFIRMADA', 'CANCELADA', 'ASISTIO']).optional(),
});

export type ItineraryQueryDTO = z.infer<typeof ItineraryQuerySchema>;

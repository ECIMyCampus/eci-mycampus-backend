import { z } from 'zod';

export const QrCredentialResponseSchema = z.object({
  registrationId: z.string(),
  eventId: z.string(),
  token: z.string(),
  qrPayload: z.string(),
  expiresAt: z.string(),
});

export type QrCredentialResponseDTO = z.infer<typeof QrCredentialResponseSchema>;

export const ScanCheckinRequestSchema = z.object({
  token: z.string().min(10),
});

export type ScanCheckinRequestDTO = z.infer<typeof ScanCheckinRequestSchema>;

export const ScanCheckinResponseSchema = z.object({
  attendeeName: z.string(),
  eventTitle: z.string(),
  status: z.enum(['ASISTIO']),
  checkinAt: z.string(),
  message: z.string(),
});

export type ScanCheckinResponseDTO = z.infer<typeof ScanCheckinResponseSchema>;

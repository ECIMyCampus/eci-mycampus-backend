import { z } from 'zod';

export const RegistrationResponseSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  userId: z.string(),
  status: z.enum(['CONFIRMADA', 'CANCELADA', 'ASISTIO']),
  registeredAt: z.string(),
  cancelledAt: z.string().nullable(),
  eventTitle: z.string().optional(),
  eventStatus: z.string().optional(),
  cancellationReason: z.string().nullable().optional(),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  buildingId: z.string().optional(),
  specificLocation: z.string().optional(),
});

export type RegistrationResponseDTO = z.infer<typeof RegistrationResponseSchema>;

export const AttendeeItemSchema = z.object({
  registrationId: z.string(),
  userId: z.string(),
  fullName: z.string(),
  email: z.string(),
  status: z.string(),
  registeredAt: z.string(),
});

export type AttendeeItemDTO = z.infer<typeof AttendeeItemSchema>;

export const AttendeesListResponseSchema = z.object({
  eventId: z.string(),
  eventTitle: z.string(),
  totalAttendees: z.number(),
  attendees: z.array(AttendeeItemSchema),
});

export type AttendeesListResponseDTO = z.infer<typeof AttendeesListResponseSchema>;

export const FavoriteItemSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  title: z.string(),
  category: z.string(),
  eventStatus: z.string().optional(),
  startTime: z.string(),
  endTime: z.string(),
  buildingId: z.string(),
  specificLocation: z.string(),
  createdAt: z.string(),
});

export type FavoriteItemDTO = z.infer<typeof FavoriteItemSchema>;

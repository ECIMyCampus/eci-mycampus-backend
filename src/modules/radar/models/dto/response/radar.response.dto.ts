import { z } from 'zod';

export const RadarEventItemSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  description: z.string(),
  category: z.string(),
  facultyId: z.string().nullable(),
  organizerId: z.string(),
  organizerName: z.string(),
  buildingId: z.string(),
  buildingName: z.string().nullable().optional(),
  specificLocation: z.string(),
  startTime: z.string(),
  endTime: z.string(),
  status: z.string(),
  accessType: z.string(),
  price: z.string(),
  isPublic: z.boolean(),
  requiresRegistration: z.boolean(),
  maxCapacity: z.number().nullable(),
  availableCapacity: z.number().nullable(),
  imageUrl: z.string().nullable(),
  tags: z.array(z.string()),
  modality: z.string(),
  isFeatured: z.boolean(),
  temporalStatus: z.enum(['EN_CURSO', 'PROXIMO', 'FINALIZADO']),
  isLive: z.boolean(),
  createdAt: z.string(),
});

export type RadarEventItemDTO = z.infer<typeof RadarEventItemSchema>;

export const RadarFeedResponseSchema = z.object({
  data: z.array(RadarEventItemSchema),
  pagination: z.object({
    page: z.number(),
    limit: z.number(),
    total: z.number(),
    totalPages: z.number(),
  }),
  activeEventsCount: z.number(),
  upcomingEventsCount: z.number(),
});

export type RadarFeedResponseDTO = z.infer<typeof RadarFeedResponseSchema>;

export const BuildingMapPinEventSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  category: z.string(),
  specificLocation: z.string(),
  startTime: z.string(),
  endTime: z.string(),
  temporalStatus: z.enum(['EN_CURSO', 'PROXIMO', 'FINALIZADO']),
  isLive: z.boolean(),
});

export type BuildingMapPinEventDTO = z.infer<typeof BuildingMapPinEventSchema>;

export const BuildingMapPinSchema = z.object({
  buildingId: z.string(),
  buildingName: z.string(),
  latitude: z.number().nullable().optional(),
  longitude: z.number().nullable().optional(),
  totalEvents: z.number(),
  hasLiveEvents: z.boolean(),
  events: z.array(BuildingMapPinEventSchema),
});

export type BuildingMapPinDTO = z.infer<typeof BuildingMapPinSchema>;

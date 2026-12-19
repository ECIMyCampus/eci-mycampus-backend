import { z } from 'zod';
import {
  ACCESS_TYPES,
  EVENT_CATEGORIES,
  EVENT_REPORT_REASONS,
  EVENT_STATUSES,
  REGISTRATION_STATUSES,
  REPORT_STATUSES,
} from '../../domain/enums';

/**
 * Output DTO schemas defined with Zod so that:
 *  1. OpenAPI docs (/docs) stay automatically synchronized.
 *  2. Fastify serializes ONLY declared fields (Prisma entities never leak directly).
 */
export const EventResponseSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  category: z.enum(EVENT_CATEGORIES),
  facultyId: z.string().nullable(),
  organizerId: z.string(),
  organizerName: z.string(),
  buildingId: z.string(),
  specificLocation: z.string(),
  startTime: z.string(),
  endTime: z.string(),
  originalEndTime: z.string(),
  status: z.enum(EVENT_STATUSES),
  accessType: z.enum(ACCESS_TYPES),
  price: z.string(),
  isPublic: z.boolean(),
  requiresRegistration: z.boolean(),
  maxCapacity: z.number().int().nullable(),
  availableCapacity: z.number().int().nullable(),
  imageUrl: z.string().nullable(),
  tags: z.array(z.string()),
  modality: z.string(),
  paymentInstructions: z.string().nullable(),
  isFeatured: z.boolean(),
  rejectionReason: z.string().nullable(),
  cancellationReason: z.string().nullable(),
  temporalStatus: z.enum(['EN_CURSO', 'PROXIMO', 'FINALIZADO']),
  isLive: z.boolean(),
});

export const RadarEventResponseSchema = EventResponseSchema.extend({
  registrationsCount: z.number().int(),
  favoritesCount: z.number().int(),
});

export const RegistrationResponseSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  userId: z.string(),
  status: z.enum(REGISTRATION_STATUSES),
  registeredAt: z.string(),
});

export const EventReportResponseSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  reason: z.enum(EVENT_REPORT_REASONS),
  description: z.string().nullable(),
  status: z.enum(REPORT_STATUSES),
  createdAt: z.string(),
});

export const PosterValidationResponseSchema = z.object({
  isValid: z.boolean(),
  detectedFormat: z.string(),
  fileSizeBytes: z.number().int(),
});

export const PosterUploadValidationResponseSchema = z.object({
  valid: z.literal(true),
  posterUrl: z.string().url(),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  sizeBytes: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

/**
 * Generic OpenGraph preview payload returned without querying event entities (D-09).
 * `ogUrl` and `ogImage` are strictly absolute URLs and are omitted when `PUBLIC_WEB_URL`
 * is not configured so relative paths are never exposed as canonical URLs.
 */
export const OpenGraphMetadataResponseSchema = z.object({
  ogTitle: z.string(),
  ogDescription: z.string(),
  ogType: z.string(),
  ogUrl: z.string().url().optional(),
  ogImage: z.string().url().optional(),
  ogSiteName: z.string(),
});

export type EventResponseDTO = z.infer<typeof EventResponseSchema>;
export type RadarEventResponseDTO = z.infer<typeof RadarEventResponseSchema>;
export type RegistrationResponseDTO = z.infer<typeof RegistrationResponseSchema>;
export type EventReportResponseDTO = z.infer<typeof EventReportResponseSchema>;
export type PosterValidationResponseDTO = z.infer<typeof PosterValidationResponseSchema>;
export type PosterUploadValidationResponseDTO = z.infer<typeof PosterUploadValidationResponseSchema>;
export type OpenGraphMetadataResponseDTO = z.infer<typeof OpenGraphMetadataResponseSchema>;

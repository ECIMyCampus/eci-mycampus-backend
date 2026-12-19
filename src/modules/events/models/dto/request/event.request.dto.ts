import { z } from 'zod';
import { ACCESS_TYPES, EVENT_CATEGORIES, EVENT_REPORT_REASONS } from '../../domain/enums';

const ISO_DATETIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;

/**
 * ISO-8601 datetime with timezone offset, where seconds and offset colon are optional.
 * Zod 4 requires both in `datetime()`; this preserves previously accepted request payloads.
 */
const isoDatetime = (message: string) =>
  z
    .string()
    .meta({ format: 'date-time' })
    .refine((value) => {
      const match = ISO_DATETIME.exec(value);
      return (
        match !== null && z.iso.date().safeParse(match[1]).success && !Number.isNaN(new Date(value).getTime())
      );
    }, message);

export const EventCreationRequestSchema = z
  .object({
    title: z.string().trim().min(5, 'El título debe tener al menos 5 caracteres').max(150),
    description: z.string().trim().min(10, 'La descripción debe tener al menos 10 caracteres').max(5000),
    category: z.enum(EVENT_CATEGORIES),
    facultyId: z.guid('Identificador de facultad no válido').optional(),
    buildingId: z.string().trim().min(1, 'El edificio es obligatorio'),
    specificLocation: z.string().trim().min(2, 'La ubicación específica (salón/piso) es obligatoria'),
    startTime: isoDatetime('Fecha de inicio no válida (ISO-8601)'),
    endTime: isoDatetime('Fecha de finalización no válida (ISO-8601)'),
    accessType: z.enum(ACCESS_TYPES).default('LIBRE'),
    isPublic: z.boolean().default(true),
    requiresRegistration: z.boolean().default(false),
    maxCapacity: z.number().int().positive().max(100000).optional(),
    price: z.number().nonnegative().max(100_000_000).default(0),
    imageUrl: z.string().url('URL de imagen no válida').optional(),
    tags: z.array(z.string().trim().max(50)).default([]),
    modality: z.enum(['PRESENCIAL', 'VIRTUAL', 'HIBRIDO']).default('PRESENCIAL'),
    paymentInstructions: z.string().trim().max(1000).nullable().optional(),
    asDraft: z.boolean().default(false),
  })
  .strict();

export const EventUpdateRequestSchema = z
  .object({
    title: z.string().trim().min(5).max(150).optional(),
    description: z.string().trim().min(10).max(5000).optional(),
    category: z.enum(EVENT_CATEGORIES).optional(),
    facultyId: z.guid('Identificador de facultad no válido').nullable().optional(),
    buildingId: z.string().trim().min(1).optional(),
    specificLocation: z.string().trim().min(2).optional(),
    startTime: isoDatetime('Fecha de inicio no válida (ISO-8601)').optional(),
    endTime: isoDatetime('Fecha de finalización no válida (ISO-8601)').optional(),
    accessType: z.enum(ACCESS_TYPES).optional(),
    isPublic: z.boolean().optional(),
    requiresRegistration: z.boolean().optional(),
    maxCapacity: z.number().int().positive().max(100000).nullable().optional(),
    price: z.number().nonnegative().max(100_000_000).optional(),
    imageUrl: z.string().url('URL de imagen no válida').nullable().optional(),
    tags: z.array(z.string().trim().max(50)).optional(),
    modality: z.enum(['PRESENCIAL', 'VIRTUAL', 'HIBRIDO']).optional(),
    paymentInstructions: z.string().trim().max(1000).nullable().optional(),
    submit: z.boolean().optional(),
  })
  .strict();

export const EventExtensionRequestSchema = z
  .object({
    newEndTime: isoDatetime('Fecha extendida de finalización no válida (ISO-8601)'),
  })
  .strict();

export const EventCancellationRequestSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(10, 'Se requiere un motivo justificado para la cancelación (10 a 500 caracteres, MC-RN-051 / D-11).')
      .max(500),
  })
  .strict();

export const EventRelocationRequestSchema = z
  .object({
    buildingId: z.string().trim().min(1, 'El nuevo edificio es obligatorio'),
    specificLocation: z.string().trim().min(2, 'La nueva ubicación específica es obligatoria'),
  })
  .strict();

export const EventDuplicateRequestSchema = z
  .object({
    startTime: isoDatetime('Nueva fecha de inicio no válida (ISO-8601)'),
    endTime: isoDatetime('Nueva fecha de finalización no válida (ISO-8601)'),
  })
  .strict();

export const PosterValidationRequestSchema = z
  .object({
    base64Data: z.string().min(1, 'El contenido base64 del póster es obligatorio'),
    maxSizeBytes: z.number().int().positive().optional(),
  })
  .strict();

export const RadarFilterRequestSchema = z.object({
  facultyId: z.guid('Identificador de facultad no válido').optional(),
  category: z.enum(EVENT_CATEGORIES).optional(),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha debe tener formato YYYY-MM-DD')
    .optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const EventIdParamsSchema = z.object({
  id: z
    .uuid('ID de evento no válido')
    .refine(
      (value) =>
        value !== '00000000-0000-0000-0000-000000000000' &&
        value.toLowerCase() !== 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      'ID de evento no válido',
    ),
});

export const EventRejectionRequestSchema = z
  .object({
    reason: z.string().trim().min(10, 'El motivo de rechazo debe tener al menos 10 caracteres').max(500),
  })
  .strict();

export const EventReportCreationRequestSchema = z
  .object({
    reason: z.enum(EVENT_REPORT_REASONS),
    description: z
      .string()
      .trim()
      .max(500, 'La descripción del reporte no puede superar 500 caracteres')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.reason === 'OTRO' && (!data.description || data.description.length < 10)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['description'],
        message: 'La descripción es obligatoria (mínimo 10 caracteres) cuando el motivo es OTRO.',
      });
    }
  });

export type EventCreationRequestDTO = z.infer<typeof EventCreationRequestSchema>;
export type EventUpdateRequestDTO = z.infer<typeof EventUpdateRequestSchema>;
export type EventExtensionRequestDTO = z.infer<typeof EventExtensionRequestSchema>;
export type EventCancellationRequestDTO = z.infer<typeof EventCancellationRequestSchema>;
export type EventRelocationRequestDTO = z.infer<typeof EventRelocationRequestSchema>;
export type EventDuplicateRequestDTO = z.infer<typeof EventDuplicateRequestSchema>;
export type PosterValidationRequestDTO = z.infer<typeof PosterValidationRequestSchema>;
export type RadarFilterRequestDTO = z.infer<typeof RadarFilterRequestSchema>;
export type EventIdParamsDTO = z.infer<typeof EventIdParamsSchema>;
export type EventRejectionRequestDTO = z.infer<typeof EventRejectionRequestSchema>;
export type EventReportCreationRequestDTO = z.infer<typeof EventReportCreationRequestSchema>;

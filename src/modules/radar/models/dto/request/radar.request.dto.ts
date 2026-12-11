import { z } from 'zod';
import { dateFilter } from '../../../../../shared/utils/date-filter';

const RadarQueryObjectSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  category: z
    .enum(['ACADEMICO', 'DEPORTIVO', 'CULTURAL', 'ESTUDIANTIL', 'INSTITUCIONAL', 'BIENESTAR'])
    .optional(),
  facultyId: z.string().optional(),
  buildingId: z.string().optional(),
  modality: z.enum(['PRESENCIAL', 'VIRTUAL', 'HIBRIDO']).optional(),
  search: z.string().trim().optional(),
  q: z.string().trim().optional(),
  /** Eventos que empiezan desde esta fecha. Acepta fecha ISO con hora o solo `YYYY-MM-DD` (hora de Colombia). */
  startDate: dateFilter('start'),
  /** Eventos que terminan hasta esta fecha. Acepta fecha ISO con hora o solo `YYYY-MM-DD` (hora de Colombia). */
  endDate: dateFilter('end'),
  accessType: z.enum(['LIBRE', 'REGISTRO_PREVIO', 'EXCLUSIVO_FACULTAD']).optional(),
  isFree: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((val) => (typeof val === 'string' ? val === 'true' : val))
    .optional(),
  featuredOnly: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((val) => (typeof val === 'string' ? val === 'true' : val))
    .optional(),
  activeOnly: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((val) => (typeof val === 'string' ? val === 'true' : val))
    .optional(),
});

export const RadarQuerySchema = RadarQueryObjectSchema.transform(({ q, search, ...rest }) => {
  const resolvedSearch = search || q;
  return resolvedSearch ? { ...rest, search: resolvedSearch } : rest;
});

export type RadarQueryDTO = Omit<z.infer<typeof RadarQueryObjectSchema>, 'q'>;

export const MapPinsQuerySchema = z.object({
  date: dateFilter('start'),
  category: z
    .enum(['ACADEMICO', 'DEPORTIVO', 'CULTURAL', 'ESTUDIANTIL', 'INSTITUCIONAL', 'BIENESTAR'])
    .optional(),
});

export type MapPinsQueryDTO = z.infer<typeof MapPinsQuerySchema>;

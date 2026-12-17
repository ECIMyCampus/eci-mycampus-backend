import { z } from 'zod';
import { CAMPUS_PLACE_TYPES, CAMPUS_SERVICE_TYPES } from '../../domain/building';

export const BuildingParamsSchema = z.object({
  id: z.string().trim().min(1, 'El identificador o código de edificio es obligatorio'),
});

export const PlacesQuerySchema = z.object({
  buildingId: z.string().trim().optional(),
  type: z.enum(CAMPUS_PLACE_TYPES).optional(),
  minCapacity: z.coerce.number().int().positive().optional(),
});

export const ServicesQuerySchema = z.object({
  serviceType: z.enum(CAMPUS_SERVICE_TYPES).optional(),
  buildingId: z.string().trim().optional(),
});

export const ProgramsQuerySchema = z.object({
  facultyId: z.string().trim().uuid('Identificador de facultad inválido.').optional(),
  degreeLevel: z.enum(['PREGRADO', 'POSGRADO']).optional(),
  activeOnly: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((val) => (typeof val === 'string' ? val === 'true' : val))
    .optional(),
});

export type BuildingParamsDTO = z.infer<typeof BuildingParamsSchema>;
export type PlacesQueryDTO = z.infer<typeof PlacesQuerySchema>;
export type ServicesQueryDTO = z.infer<typeof ServicesQuerySchema>;
export type ProgramsQueryDTO = z.infer<typeof ProgramsQuerySchema>;

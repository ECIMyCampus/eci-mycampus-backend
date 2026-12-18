import { z } from 'zod';
import { CAMPUS_PLACE_TYPES, CAMPUS_SERVICE_TYPES } from '../../domain/building';

/** Building WGS84 latitude and longitude pair. Sent together or omitted together. */
const coordinates = {
  latitude: z.number().min(-90, 'La latitud debe estar entre -90 y 90').max(90, 'La latitud debe estar entre -90 y 90').nullable().optional(),
  longitude: z.number().min(-180, 'La longitud debe estar entre -180 y 180').max(180, 'La longitud debe estar entre -180 y 180').nullable().optional(),
};

const bothOrNone = (data: { latitude?: number | null; longitude?: number | null }) =>
  (data.latitude === undefined) === (data.longitude === undefined) &&
  (data.latitude === null) === (data.longitude === null);
const bothOrNoneMessage = { message: 'La latitud y la longitud deben enviarse juntas', path: ['latitude'] };

export const CreateBuildingRequestSchema = z
  .object({
    code: z.string().trim().min(2, 'El código debe tener al menos 2 caracteres').max(20).toUpperCase(),
    name: z.string().trim().min(2, 'El nombre debe tener al menos 2 caracteres').max(100),
    description: z.string().trim().max(500).nullable().optional(),
    svgElementId: z.string().trim().max(50).nullable().optional(),
    imageUrl: z.string().url('URL de imagen no válida').nullable().optional(),
    floorsCount: z.coerce.number().int().min(1, 'El número de pisos debe ser al menos 1').max(20).default(1),
    academicInfo: z.string().trim().max(255).nullable().optional(),
    ...coordinates,
  })
  .strict()
  .refine(bothOrNone, bothOrNoneMessage);

export const UpdateBuildingRequestSchema = z
  .object({
    code: z.string().trim().min(2).max(20).toUpperCase().optional(),
    name: z.string().trim().min(2).max(100).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    svgElementId: z.string().trim().max(50).nullable().optional(),
    imageUrl: z.string().url('URL de imagen no válida').nullable().optional(),
    floorsCount: z.coerce.number().int().min(1).max(20).optional(),
    academicInfo: z.string().trim().max(255).nullable().optional(),
    ...coordinates,
  })
  .strict()
  .refine(bothOrNone, bothOrNoneMessage);

export const UpdateBuildingStatusRequestSchema = z
  .object({
    isActive: z.boolean(),
    reason: z.string().trim().min(5, 'Se requiere un motivo justificado para cambiar el estado').optional(),
  })
  .strict();

export const CreatePlaceRequestSchema = z
  .object({
    buildingId: z.string().trim().min(1, 'El ID de edificio es obligatorio'),
    name: z.string().trim().min(2, 'El nombre del espacio debe tener al menos 2 caracteres').max(100),
    floor: z.string().trim().min(1, 'El piso o nivel es obligatorio').max(50),
    maxPhysicalCapacity: z.coerce
      .number()
      .int()
      .min(1, 'El aforo físico máximo debe ser de al menos 1 persona (RN-020)')
      .max(2000, 'El aforo supera el límite estructural institucional'),
    type: z.enum(CAMPUS_PLACE_TYPES).default('AULA'),
  })
  .strict();

export const UpdatePlaceRequestSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    floor: z.string().trim().min(1).max(50).optional(),
    maxPhysicalCapacity: z.coerce.number().int().min(1).max(2000).optional(),
    type: z.enum(CAMPUS_PLACE_TYPES).optional(),
  })
  .strict();

export const UpdatePlaceStatusRequestSchema = z
  .object({
    isActive: z.boolean(),
  })
  .strict();

export const CreateServiceRequestSchema = z
  .object({
    name: z.string().trim().min(2, 'El nombre del servicio debe tener al menos 2 caracteres').max(100),
    serviceType: z.enum(CAMPUS_SERVICE_TYPES),
    operatingHours: z
      .string()
      .trim()
      .max(100)
      .regex(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]\s*-\s*([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/, 'El horario debe cumplir el formato HH:MM - HH:MM (RN-012)')
      .nullable()
      .optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    buildingId: z.string().trim().min(1, 'El ID de edificio es obligatorio'),
  })
  .strict();

export const UpdateServiceRequestSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    serviceType: z.enum(CAMPUS_SERVICE_TYPES).optional(),
    operatingHours: z
      .string()
      .trim()
      .max(100)
      .regex(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]\s*-\s*([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/, 'El horario debe cumplir el formato HH:MM - HH:MM (RN-012)')
      .nullable()
      .optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    buildingId: z.string().trim().min(1).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const CreateSportsFacilityRequestSchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(2, 'El código debe tener al menos 2 caracteres')
      .max(20)
      .toUpperCase(),
    name: z
      .string()
      .trim()
      .min(3, 'El nombre debe tener al menos 3 caracteres')
      .max(120),
    sportTypes: z
      .array(z.string().trim().min(2, 'Cada disciplina debe tener al menos 2 caracteres').max(50))
      .min(1, 'Debe incluir al menos una disciplina deportiva'),
    svgElementId: z.string().trim().min(2).max(50).optional(),
    ...coordinates,
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(bothOrNone, bothOrNoneMessage);

export const UpdateSportsFacilityRequestSchema = z
  .object({
    code: z.string().trim().min(2).max(20).toUpperCase().optional(),
    name: z.string().trim().min(3).max(120).optional(),
    sportTypes: z
      .array(z.string().trim().min(2).max(50))
      .min(1, 'Debe incluir al menos una disciplina deportiva')
      .optional(),
    svgElementId: z.string().trim().min(2).max(50).optional(),
    ...coordinates,
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(bothOrNone, bothOrNoneMessage)
  .refine((data) => Object.values(data).some((val) => val !== undefined), {
    message: 'Debe enviar al menos un campo para actualizar',
  });

export type CreateBuildingDTO = z.infer<typeof CreateBuildingRequestSchema>;
export type UpdateBuildingDTO = z.infer<typeof UpdateBuildingRequestSchema>;
export type UpdateBuildingStatusDTO = z.infer<typeof UpdateBuildingStatusRequestSchema>;
export type CreatePlaceDTO = z.infer<typeof CreatePlaceRequestSchema>;
export type UpdatePlaceDTO = z.infer<typeof UpdatePlaceRequestSchema>;
export type UpdatePlaceStatusDTO = z.infer<typeof UpdatePlaceStatusRequestSchema>;
export type CreateServiceDTO = z.infer<typeof CreateServiceRequestSchema>;
export type UpdateServiceDTO = z.infer<typeof UpdateServiceRequestSchema>;
export type CreateSportsFacilityDTO = z.infer<typeof CreateSportsFacilityRequestSchema>;
export type UpdateSportsFacilityDTO = z.infer<typeof UpdateSportsFacilityRequestSchema>;

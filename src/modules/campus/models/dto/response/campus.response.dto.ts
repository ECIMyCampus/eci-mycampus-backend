import { z } from 'zod';
import { CAMPUS_SERVICE_TYPES } from '../../domain/building';

export const CampusPlaceResponseSchema = z.object({
  id: z.string(),
  buildingId: z.string(),
  name: z.string(),
  floor: z.string(),
  maxPhysicalCapacity: z.number().int(),
  type: z.string(),
  isActive: z.boolean(),
});

export const CampusServiceResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  serviceType: z.enum(CAMPUS_SERVICE_TYPES),
  operatingHours: z.string().nullable(),
  phone: z.string().nullable(),
  buildingId: z.string(),
  buildingName: z.string().optional(),
  isActive: z.boolean(),
});

/** Coordenada WGS84 para el mapa; null si el lugar aún no está georreferenciado. */
const LatitudeSchema = z.number().min(-90).max(90).nullable();
const LongitudeSchema = z.number().min(-180).max(180).nullable();

export const BuildingResponseSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  svgElementId: z.string().nullable(),
  hasSvgGeometry: z.boolean(),
  imageUrl: z.string().nullable(),
  floorsCount: z.number().int(),
  academicInfo: z.string().nullable(),
  latitude: LatitudeSchema,
  longitude: LongitudeSchema,
  isActive: z.boolean(),
  places: z.array(CampusPlaceResponseSchema).optional(),
  services: z.array(CampusServiceResponseSchema).optional(),
});

export const AcademicProgramResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  code: z.string(),
  degreeLevel: z.string(),
  facultyId: z.string(),
  facultyName: z.string().nullable(),
  accentColor: z.string().nullable(),
  officialUrl: z.string().nullable(),
  isActive: z.boolean(),
});

export const FacultyResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  hexColor: z.string(),
  isActive: z.boolean(),
  programs: z.array(AcademicProgramResponseSchema).optional(),
});

export const SportsFacilityResponseSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  sportTypes: z.array(z.string()),
  svgElementId: z.string(),
  latitude: LatitudeSchema,
  longitude: LongitudeSchema,
  isActive: z.boolean(),
});

export type CampusPlaceResponseDTO = z.infer<typeof CampusPlaceResponseSchema>;
export type CampusServiceResponseDTO = z.infer<typeof CampusServiceResponseSchema>;
export type BuildingResponseDTO = z.infer<typeof BuildingResponseSchema>;
export type AcademicProgramResponseDTO = z.infer<typeof AcademicProgramResponseSchema>;
export type FacultyResponseDTO = z.infer<typeof FacultyResponseSchema>;
export type SportsFacilityResponseDTO = z.infer<typeof SportsFacilityResponseSchema>;

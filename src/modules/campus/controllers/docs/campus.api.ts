import { z } from 'zod';
import {
  BuildingParamsSchema,
  PlacesQuerySchema,
  ProgramsQuerySchema,
  ServicesQuerySchema,
} from '../../models/dto/request/campus.request.dto';
import {
  AcademicProgramResponseSchema,
  BuildingResponseSchema,
  CampusPlaceResponseSchema,
  CampusServiceResponseSchema,
  FacultyResponseSchema,
  SportsFacilityResponseSchema,
} from '../../models/dto/response/campus.response.dto';
import { ErrorResponseSchema } from '../../../../shared/errors/error.response.dto';

const TAG = ['Campus e Infraestructura'];

const NotModifiedResponse = z.undefined().describe('Contenido vigente según ETag');

const errors = {
  400: ErrorResponseSchema.describe('Identificador inválido o solicitud malformada'),
  404: ErrorResponseSchema.describe('Recurso no encontrado'),
  409: ErrorResponseSchema.describe('Conflicto con recursos existentes'),
  422: ErrorResponseSchema.describe('Violación de regla de negocio (RN-013, RN-020)'),
  500: ErrorResponseSchema.describe('Error interno del servidor'),
};

export const CampusApi = {
  getBuildings: {
    tags: TAG,
    summary: 'Listar edificios del campus',
    description: 'Devuelve todos los edificios activos con sus respectivos salones y servicios.',
    response: {
      200: z.array(BuildingResponseSchema),
      304: NotModifiedResponse,
    },
  },

  getBuildingById: {
    tags: TAG,
    summary: 'Consultar detalle de un edificio',
    description: 'Búsqueda por UUID, código de bloque (ej. BLQ-A) o identificador de elemento SVG.',
    params: BuildingParamsSchema,
    response: {
      200: BuildingResponseSchema,
      304: NotModifiedResponse,
      400: errors[400],
      404: errors[404],
    },
  },

  getPlaces: {
    tags: TAG,
    summary: 'Listar espacios y aulas físicas',
    description: 'Búsqueda de espacios por edificio, tipo y aforo mínimo.',
    querystring: PlacesQuerySchema,
    response: {
      200: z.array(CampusPlaceResponseSchema),
      304: NotModifiedResponse,
    },
  },

  getServices: {
    tags: TAG,
    summary: 'Listar servicios esenciales del campus',
    description: 'Directorio de servicios (cafeterías, biblioteca, salud, fotocopias) con horarios.',
    querystring: ServicesQuerySchema,
    response: {
      200: z.array(CampusServiceResponseSchema),
      304: NotModifiedResponse,
    },
  },

  getFaculties: {
    tags: TAG,
    summary: 'Listar facultades del campus',
    description: 'Lista de facultades activas con su paleta de color institucional.',
    response: {
      200: z.array(FacultyResponseSchema),
      304: NotModifiedResponse,
    },
  },

  getPrograms: {
    tags: TAG,
    summary: 'Listar programas académicos',
    description: 'Catálogo de carreras de pregrado y posgrado de la Escuela.',
    querystring: ProgramsQuerySchema,
    response: {
      200: z.array(AcademicProgramResponseSchema),
      304: NotModifiedResponse,
      400: errors[400],
      404: errors[404],
    },
  },

  getSportsFacilities: {
    tags: TAG,
    summary: 'Listar escenarios deportivos',
    description: 'Lista de canchas, polideportivos y gimnasios del campus.',
    response: {
      200: z.array(SportsFacilityResponseSchema),
      304: NotModifiedResponse,
    },
  },
} as const;

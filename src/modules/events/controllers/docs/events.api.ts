import { z } from 'zod';
import {
  EventCancellationRequestSchema,
  EventCreationRequestSchema,
  EventDuplicateRequestSchema,
  EventExtensionRequestSchema,
  EventIdParamsSchema,
  EventRejectionRequestSchema,
  EventRelocationRequestSchema,
  EventReportCreationRequestSchema,
  EventUpdateRequestSchema,
  RadarFilterRequestSchema,
} from '../../models/dto/request/event.request.dto';
import {
  EventReportResponseSchema,
  EventResponseSchema,
  OpenGraphMetadataResponseSchema,
  PosterUploadValidationResponseSchema,
  PosterValidationResponseSchema,
  RadarEventResponseSchema,
  RegistrationResponseSchema,
} from '../../models/dto/response/event.response.dto';
import { ErrorResponseSchema } from '../../../../shared/errors/error.response.dto';
import { EVENT_STATUSES } from '../../models/domain/enums';

/**
 * Contrato documental de la API (OpenAPI / Swagger).
 */
const TAG = ['Eventos'];
const bearer = [{ bearerAuth: [] }];

const errors = {
  400: ErrorResponseSchema.describe('Datos de entrada malformados'),
  401: ErrorResponseSchema.describe('No autenticado'),
  403: ErrorResponseSchema.describe('Capacidad o propiedad insuficiente para ejecutar esta acción'),
  404: ErrorResponseSchema.describe('Evento inexistente'),
  409: ErrorResponseSchema.describe('Conflicto (colisión de horario/recinto o cupos agotados)'),
  413: ErrorResponseSchema.describe('El archivo excede el tamaño máximo permitido'),
  422: ErrorResponseSchema.describe('Regla de negocio o transición de estado inválida'),
  429: ErrorResponseSchema.describe('Demasiados intentos; incluye cabecera Retry-After'),
  502: ErrorResponseSchema.describe('Error temporal del servicio de almacenamiento multimedia'),
};

export const EventsApi = {
  getRadar: {
    tags: TAG,
    summary: 'Radar de eventos en vivo y próximos',
    description:
      'OBSOLETO: usa GET /api/v1/radar, que agrega paginación, búsqueda y más filtros. ' +
      'Eventos PUBLICADOS no finalizados. Los eventos privados solo se muestran a su facultad.',
    deprecated: true,
    security: bearer,
    querystring: RadarFilterRequestSchema,
    response: { 200: z.array(RadarEventResponseSchema), 400: errors[400], 401: errors[401] },
  },

  getEventById: {
    tags: TAG,
    summary: 'Detalle de un evento',
    security: bearer,
    params: EventIdParamsSchema,
    response: { 200: EventResponseSchema, 400: errors[400], 401: errors[401], 404: errors[404] },
  },

  exportCalendarIcs: {
    tags: TAG,
    summary: 'Exportar evento al calendario personal (.ics)',
    description:
      'Genera un calendario RFC 5545 (text/calendar) con bloque VTIMEZONE America/Bogota, estado CONFIRMED o CANCELLED y dirección configurable.',
    security: bearer,
    params: EventIdParamsSchema,
    response: {
      400: errors[400],
      401: errors[401],
      404: errors[404],
    },
  },

  getOpenGraphMetadata: {
    tags: TAG,
    summary: 'Metadatos Open Graph genéricos para vista previa segura (D-09)',
    description:
      'Retorna metadatos institucionales genéricos sin consultar la entidad de eventos ni revelar su existencia o detalles. Emite ogUrl y ogImage absolutos solo cuando PUBLIC_WEB_URL está configurada.',
    params: EventIdParamsSchema,
    response: { 200: OpenGraphMetadataResponseSchema, 400: errors[400] },
  },

  createEvent: {
    tags: TAG,
    summary: 'Solicitar o publicar un evento (RF-EVT-01, RF-EVT-02, RF-EVT-03)',
    description: 'Organizadores autorizados publican directamente; el resto queda PENDIENTE_APROBACION.',
    security: bearer,
    body: EventCreationRequestSchema,
    response: { 201: EventResponseSchema, 400: errors[400], 401: errors[401], 403: errors[403], 422: errors[422] },
  },

  updateEvent: {
    tags: TAG,
    summary: 'Actualizar detalles de un evento (MC-EVT-RF-03, D-03)',
    security: bearer,
    params: EventIdParamsSchema,
    body: EventUpdateRequestSchema,
    response: {
      200: EventResponseSchema,
      400: errors[400],
      401: errors[401],
      403: errors[403],
      404: errors[404],
      409: errors[409],
      422: errors[422],
    },
  },

  extendEvent: {
    tags: TAG,
    summary: 'Ampliación horaria de un evento (MC-EVT-RF-04A, máx. +2 h)',
    security: bearer,
    params: EventIdParamsSchema,
    body: EventExtensionRequestSchema,
    response: {
      200: EventResponseSchema,
      400: errors[400],
      401: errors[401],
      403: errors[403],
      404: errors[404],
      409: errors[409],
      422: errors[422],
    },
  },

  cancelEvent: {
    tags: TAG,
    summary: 'Cancelar un evento de forma irrevocable con justificación (RF-EVT-05, RN-004, D-11)',
    security: bearer,
    params: EventIdParamsSchema,
    body: EventCancellationRequestSchema,
    response: { 200: EventResponseSchema, 400: errors[400], 401: errors[401], 403: errors[403], 404: errors[404], 422: errors[422] },
  },

  relocateEvent: {
    tags: TAG,
    summary: 'Reubicación logística de un evento (RF-EVT-13, RN-013)',
    security: bearer,
    params: EventIdParamsSchema,
    body: EventRelocationRequestSchema,
    response: { 200: EventResponseSchema, 400: errors[400], 401: errors[401], 403: errors[403], 404: errors[404], 422: errors[422] },
  },

  duplicateEvent: {
    tags: TAG,
    summary: 'Duplicación rápida de actividad (RF-EVT-08)',
    security: bearer,
    params: EventIdParamsSchema,
    body: EventDuplicateRequestSchema,
    response: { 201: EventResponseSchema, 400: errors[400], 401: errors[401], 403: errors[403], 404: errors[404], 422: errors[422] },
  },

  validatePoster: {
    tags: TAG,
    summary: 'Validación de póster (JSON Base64 o multipart/form-data) con decodificación real (RNF-SEG-07)',
    security: bearer,
    response: {
      200: PosterValidationResponseSchema,
      400: errors[400],
      401: errors[401],
      413: errors[413],
    },
  },

  validateAndUploadPoster: {
    tags: TAG,
    summary: 'Validar, limpiar metadatos EXIF y almacenar póster en Blob Storage (MC-EVT-RF-05)',
    security: bearer,
    response: {
      200: PosterUploadValidationResponseSchema,
      400: errors[400],
      401: errors[401],
      413: errors[413],
      502: errors[502],
    },
  },

  getMyEvents: {
    tags: TAG,
    summary: 'Panel del organizador: mis eventos y propuestas (RF-EVT-07)',
    security: bearer,
    querystring: z.object({ status: z.enum(EVENT_STATUSES).optional() }),
    response: { 200: z.array(EventResponseSchema), 401: errors[401] },
  },

  approveEvent: {
    tags: TAG,
    summary: 'Aprobar un evento pendiente (moderación)',
    security: bearer,
    params: EventIdParamsSchema,
    response: {
      200: EventResponseSchema,
      400: errors[400],
      401: errors[401],
      403: errors[403],
      404: errors[404],
      409: errors[409],
      422: errors[422],
    },
  },

  rejectEvent: {
    tags: TAG,
    summary: 'Rechazar un evento pendiente (moderación)',
    security: bearer,
    params: EventIdParamsSchema,
    body: EventRejectionRequestSchema,
    response: {
      200: EventResponseSchema,
      400: errors[400],
      401: errors[401],
      403: errors[403],
      404: errors[404],
      422: errors[422],
    },
  },

  registerToEvent: {
    tags: TAG,
    summary: 'Inscripción atómica con control de cupos',
    security: bearer,
    params: EventIdParamsSchema,
    response: {
      201: RegistrationResponseSchema,
      401: errors[401],
      403: errors[403],
      404: errors[404],
      409: errors[409],
      422: errors[422],
      429: errors[429],
    },
  },

  cancelMyRegistration: {
    tags: TAG,
    summary: 'Cancelar voluntariamente mi inscripción en el evento (MC-REG-RF-02)',
    security: bearer,
    params: EventIdParamsSchema,
    response: {
      200: z.object({ message: z.string() }),
      400: errors[400],
      401: errors[401],
      404: errors[404],
      409: errors[409],
      429: errors[429],
    },
  },

  reportEvent: {
    tags: TAG,
    summary: 'Denunciar un evento publicado',
    security: bearer,
    params: EventIdParamsSchema,
    body: EventReportCreationRequestSchema,
    response: {
      201: EventReportResponseSchema,
      400: errors[400],
      401: errors[401],
      403: errors[403],
      404: errors[404],
      409: errors[409],
      422: errors[422],
    },
  },
} as const;

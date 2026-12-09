import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ErrorResponseSchema } from '../../../shared/errors/error.response.dto';
import { requireAuth } from '../../../shared/security/auth.guard';
import type { RegistrationsController } from '../controllers/registrations.controller';
import {
  type EventIdParamDTO,
  EventIdParamSchema,
  type ItineraryQueryDTO,
  ItineraryQuerySchema,
} from '../models/dto/request/registration.request.dto';
import {
  AttendeesListResponseSchema,
  FavoriteItemSchema,
  RegistrationResponseSchema,
} from '../models/dto/response/registration.response.dto';

type ById = { Params: EventIdParamDTO };

export function registrationsRoutes(controller: RegistrationsController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    // Reserva de cupo / inscripción individual segura (RF-INS-01, RF-INS-02, RN-005, RN-023)
    app.post<ById>(
      '/events/:id',
      {
        schema: {
          tags: ['Inscripciones'],
          summary: 'Reservar cupo en una actividad (RF-INS-01, RF-INS-02, RN-005)',
          params: EventIdParamSchema,
          response: { 201: RegistrationResponseSchema, 429: ErrorResponseSchema },
        },
        preHandler: requireAuth,
      },
      controller.reserveSeat,
    );

    // Cancelación voluntaria de cupo (RF-INS-04, RN-006)
    app.delete<ById>(
      '/events/:id',
      {
        schema: {
          tags: ['Inscripciones'],
          summary: 'Cancelar voluntariamente cupo reservado antes del plazo límite (RF-INS-04, RN-006)',
          params: EventIdParamSchema,
          response: { 200: z.object({ message: z.string() }), 429: ErrorResponseSchema },
        },
        preHandler: requireAuth,
      },
      controller.cancelRegistration,
    );

    app.post<ById>(
      '/events/:id/cancel',
      {
        schema: {
          tags: ['Inscripciones'],
          summary: 'Cancelar voluntariamente cupo reservado (alias POST) (RF-INS-04, RN-006)',
          params: EventIdParamSchema,
          response: { 200: z.object({ message: z.string() }), 429: ErrorResponseSchema },
        },
        preHandler: requireAuth,
      },
      controller.cancelRegistration,
    );

    // Agenda personal e itinerario del estudiante (RF-USR-02A, RF-USR-03)
    app.get<{ Querystring: ItineraryQueryDTO }>(
      '/itinerary',
      {
        schema: {
          tags: ['Inscripciones'],
          summary: 'Consultar itinerario personal y actividades inscritas (RF-USR-02A, RF-USR-03)',
          querystring: ItineraryQuerySchema,
          response: { 200: z.array(RegistrationResponseSchema) },
        },
        preHandler: requireAuth,
      },
      controller.getUserItinerary,
    );

    // Actividades favoritas (RF-USR-02B)
    app.get(
      '/favorites',
      {
        schema: {
          tags: ['Favoritos'],
          summary: 'Consultar actividades marcadas como favoritas (RF-USR-02B)',
          response: { 200: z.array(FavoriteItemSchema) },
        },
        preHandler: requireAuth,
      },
      controller.getUserFavorites,
    );

    app.post<ById>(
      '/favorites/:id',
      {
        schema: {
          tags: ['Favoritos'],
          summary: 'Marcar actividad como favorita (RF-USR-02B)',
          params: EventIdParamSchema,
          response: { 200: z.object({ message: z.string() }) },
        },
        preHandler: requireAuth,
      },
      controller.addFavorite,
    );

    app.delete<ById>(
      '/favorites/:id',
      {
        schema: {
          tags: ['Favoritos'],
          summary: 'Remover actividad de favoritos (RF-USR-02B)',
          params: EventIdParamSchema,
          response: { 200: z.object({ message: z.string() }) },
        },
        preHandler: requireAuth,
      },
      controller.removeFavorite,
    );

    // Gestión y exportación de asistentes exclusivamente para organizadores (MC-REG-RF-05, D-07)
    app.get<ById>(
      '/events/:id/attendees',
      {
        schema: {
          tags: ['Inscripciones'],
          summary: 'Consultar lista de asistentes confirmados o acreditados para organizador (MC-REG-RF-05)',
          params: EventIdParamSchema,
          response: {
            200: AttendeesListResponseSchema,
            400: ErrorResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
            404: ErrorResponseSchema,
          },
        },
        preHandler: requireAuth,
      },
      controller.getAttendees,
    );

    app.get<ById>(
      '/events/:id/attendees/export',
      {
        schema: {
          tags: ['Inscripciones'],
          summary: 'Exportar lista de asistentes confirmados o acreditados en CSV para organizador (MC-REG-RF-05)',
          params: EventIdParamSchema,
          response: {
            400: ErrorResponseSchema,
            401: ErrorResponseSchema,
            403: ErrorResponseSchema,
            404: ErrorResponseSchema,
          },
        },
        preHandler: requireAuth,
      },
      controller.exportAttendeesCsv,
    );
  };
}

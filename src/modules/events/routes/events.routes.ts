import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { EventsController } from '../controllers/events.controller';
import type { OrganizerEventsController } from '../controllers/organizer-events.controller';
import { EventsApi } from '../controllers/docs/events.api';
import type {
  EventCancellationRequestDTO,
  EventCreationRequestDTO,
  EventDuplicateRequestDTO,
  EventExtensionRequestDTO,
  EventIdParamsDTO,
  EventRejectionRequestDTO,
  EventRelocationRequestDTO,
  EventReportCreationRequestDTO,
  EventUpdateRequestDTO,
  PosterValidationRequestDTO,
  RadarFilterRequestDTO,
} from '../models/dto/request/event.request.dto';
import type { EventStatus } from '../models/domain/enums';
import { requireAuth, requireCapabilities, requireCommunityMember } from '../../../shared/security/auth.guard';

type ById = { Params: EventIdParamsDTO };

/**
 * Events module HTTP routing: binds each endpoint to its schema, RBAC guard, and controller handler.
 */
export function eventsRoutes(controller: EventsController, organizerController?: OrganizerEventsController) {
  return async (fastify: FastifyInstance) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();

    // Radar and detail queries
    app.get<{ Querystring: RadarFilterRequestDTO }>(
      '/radar',
      { schema: EventsApi.getRadar, preHandler: requireAuth },
      controller.getRadar,
    );
    app.get<ById>('/:id', { schema: EventsApi.getEventById, preHandler: requireAuth }, controller.getEventById);

    // Standard iCalendar RFC 5545 export (RF-EVT-14)
    app.get<ById>(
      '/:id/calendar.ics',
      { schema: EventsApi.exportCalendarIcs, preHandler: requireAuth },
      controller.exportCalendarIcs,
    );

    // Generic Open Graph metadata for link previews without exposing event details (D-09)
    app.get<ById>('/:id/opengraph', { schema: EventsApi.getOpenGraphMetadata }, controller.getOpenGraphMetadata);

    // Organizer dashboard (RF-EVT-07)
    if (organizerController) {
      app.get<{ Querystring: { status?: EventStatus } }>(
        '/organizer/my-events',
        { schema: EventsApi.getMyEvents, preHandler: requireAuth },
        organizerController.getMyEvents,
      );
    }

    // Creation, editing, and lifecycle transitions
    app.post<{ Body: EventCreationRequestDTO }>(
      '/',
      { schema: EventsApi.createEvent, preHandler: requireCommunityMember },
      controller.createEvent,
    );

    app.put<ById & { Body: EventUpdateRequestDTO }>(
      '/:id',
      { schema: EventsApi.updateEvent, preHandler: requireAuth },
      controller.updateEvent,
    );

    app.patch<ById & { Body: EventUpdateRequestDTO }>(
      '/:id',
      { schema: EventsApi.updateEvent, preHandler: requireAuth },
      controller.updateEvent,
    );

    app.patch<ById & { Body: EventExtensionRequestDTO }>(
      '/:id/extend',
      { schema: EventsApi.extendEvent, preHandler: requireAuth },
      controller.extendEvent,
    );

    app.patch<ById & { Body: EventCancellationRequestDTO }>(
      '/:id/cancel',
      { schema: EventsApi.cancelEvent, preHandler: requireAuth },
      controller.cancelEvent,
    );

    app.post<ById & { Body: EventCancellationRequestDTO }>(
      '/:id/cancel',
      { schema: EventsApi.cancelEvent, preHandler: requireAuth },
      controller.cancelEvent,
    );

    app.patch<ById & { Body: EventRelocationRequestDTO }>(
      '/:id/relocate',
      { schema: EventsApi.relocateEvent, preHandler: requireAuth },
      controller.relocateEvent,
    );

    app.post<ById & { Body: EventDuplicateRequestDTO }>(
      '/:id/duplicate',
      { schema: EventsApi.duplicateEvent, preHandler: requireCommunityMember },
      controller.duplicateEvent,
    );

    app.post<{ Body: PosterValidationRequestDTO }>(
      '/validate-poster',
      {
        schema: EventsApi.validatePoster,
        bodyLimit: 8 * 1024 * 1024,
        preHandler: requireAuth,
      },
      controller.validatePoster,
    );

    app.post(
      '/poster-validations',
      {
        schema: EventsApi.validateAndUploadPoster,
        preHandler: requireAuth,
      },
      controller.validateAndUploadPoster,
    );

    // Registrations and reports
    app.post<ById>(
      '/:id/register',
      { schema: EventsApi.registerToEvent, preHandler: requireAuth },
      controller.registerToEvent,
    );

    app.post<ById>(
      '/:id/registrations',
      { schema: EventsApi.registerToEvent, preHandler: requireAuth },
      controller.registerToEvent,
    );

    app.delete<ById>(
      '/:id/registrations/me',
      { schema: EventsApi.cancelMyRegistration, preHandler: requireAuth },
      controller.cancelMyRegistration,
    );

    app.post<ById & { Body: EventReportCreationRequestDTO }>(
      '/:id/reports',
      { schema: EventsApi.reportEvent, preHandler: requireAuth },
      controller.reportEvent,
    );

    // Moderation
    app.patch<ById>(
      '/:id/approve',
      { schema: EventsApi.approveEvent, preHandler: requireCapabilities('APROBADOR') },
      controller.approveEvent,
    );

    app.patch<ById & { Body: EventRejectionRequestDTO }>(
      '/:id/reject',
      { schema: EventsApi.rejectEvent, preHandler: requireCapabilities('APROBADOR') },
      controller.rejectEvent,
    );
  };
}

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { EventMapper } from '../mappers/event.mapper';
import {
  PosterValidationRequestSchema,
  type EventCancellationRequestDTO,
  type EventCreationRequestDTO,
  type EventDuplicateRequestDTO,
  type EventExtensionRequestDTO,
  type EventIdParamsDTO,
  type EventRejectionRequestDTO,
  type EventRelocationRequestDTO,
  type EventReportCreationRequestDTO,
  type EventUpdateRequestDTO,
  type PosterValidationRequestDTO,
  type RadarFilterRequestDTO,
} from '../models/dto/request/event.request.dto';
import { MAX_POSTER_IMAGE_BYTES } from '../../../shared/application/blob-storage';
import { BadRequestException, PayloadTooLargeException } from '../../../shared/errors/app.exception';
import { readSingleMultipartImage } from '../../../shared/http/multipart';
import { currentActor } from '../../../shared/security/auth.guard';
import type { ICalendarGenerator } from '../adapters/calendar-generator';
import type { IEventsService } from '../services/events.service';

type WithParams = { Params: EventIdParamsDTO };

/**
 * Controlador delgado: la validación sintáctica (Zod), la autorización (guards)
 * y el manejo de errores (GlobalErrorHandler) ocurren fuera de aquí.
 * Cada método: DTO -> Domain (mapper) -> servicio -> Domain -> ResponseDTO.
 */
export class EventsController {
  constructor(
    private readonly eventsService: IEventsService,
    private readonly mapper: EventMapper,
    private readonly calendarGenerator: ICalendarGenerator,
    private readonly publicWebUrl?: string,
  ) {}

  getRadar = async (request: FastifyRequest<{ Querystring: RadarFilterRequestDTO }>, reply: FastifyReply) => {
    const criteria = this.mapper.toRadarCriteria(request.query, request.actor);
    const entries = await this.eventsService.getRadar(criteria);
    const now = new Date();
    return reply.status(200).send(entries.map((entry) => this.mapper.toRadarResponse(entry, now)));
  };

  getEventById = async (request: FastifyRequest<WithParams>, reply: FastifyReply) => {
    const event = await this.eventsService.getEventById(request.params.id, request.actor);
    return reply.status(200).send(this.mapper.toResponse(event));
  };

  createEvent = async (request: FastifyRequest<{ Body: EventCreationRequestDTO }>, reply: FastifyReply) => {
    const organizer = currentActor(request);
    const domain = this.mapper.toDomain(request.body, organizer);
    const created = await this.eventsService.createEvent(domain, organizer, request.body.asDraft);
    return reply.status(201).send(this.mapper.toResponse(created));
  };

  updateEvent = async (
    request: FastifyRequest<WithParams & { Body: EventUpdateRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const { startTime, endTime, price, submit, ...rest } = request.body;
    const updates = {
      ...rest,
      ...(startTime ? { startTime: new Date(startTime) } : {}),
      ...(endTime ? { endTime: new Date(endTime) } : {}),
      ...(price !== undefined ? { price: price.toFixed(2) } : {}),
    };
    const updated = await this.eventsService.updateEvent(
      request.params.id,
      updates,
      actor,
      submit !== undefined ? { submit } : undefined,
    );
    return reply.status(200).send(this.mapper.toResponse(updated));
  };

  extendEvent = async (
    request: FastifyRequest<WithParams & { Body: EventExtensionRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const extended = await this.eventsService.extendEvent(
      request.params.id,
      new Date(request.body.newEndTime),
      actor,
    );
    return reply.status(200).send(this.mapper.toResponse(extended));
  };

  cancelEvent = async (
    request: FastifyRequest<WithParams & { Body: EventCancellationRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const event = await this.eventsService.cancelEvent(request.params.id, actor, request.body.reason);
    return reply.status(200).send(this.mapper.toResponse(event));
  };

  relocateEvent = async (
    request: FastifyRequest<WithParams & { Body: EventRelocationRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const relocated = await this.eventsService.relocateEvent(
      request.params.id,
      request.body.buildingId,
      request.body.specificLocation,
      actor,
    );
    return reply.status(200).send(this.mapper.toResponse(relocated));
  };

  duplicateEvent = async (
    request: FastifyRequest<WithParams & { Body: EventDuplicateRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const duplicated = await this.eventsService.duplicateEvent(
      request.params.id,
      new Date(request.body.startTime),
      new Date(request.body.endTime),
      actor,
    );
    return reply.status(201).send(this.mapper.toResponse(duplicated));
  };

  validatePoster = async (
    request: FastifyRequest<{ Body: PosterValidationRequestDTO }>,
    reply: FastifyReply,
  ) => {
    if (request.isMultipart()) {
      const uploaded = await readSingleMultipartImage(request, {
        maxBytes: MAX_POSTER_IMAGE_BYTES,
        maxBytesLabel: '5 MB',
        allowedFileFieldNames: ['file', 'poster', 'image'],
        allowedTextFieldNames: ['maxSizeBytes'],
      });
      let requestedMaxSizeBytes: number | undefined;
      if (uploaded.fields.maxSizeBytes !== undefined) {
        const parsedMax = Number(uploaded.fields.maxSizeBytes);
        if (!Number.isInteger(parsedMax) || parsedMax <= 0) {
          throw new BadRequestException('El campo maxSizeBytes debe ser un entero positivo.');
        }
        requestedMaxSizeBytes = parsedMax;
      }
      const result = await this.eventsService.validatePoster(
        uploaded.buffer,
        requestedMaxSizeBytes,
        uploaded.declaredMimeType,
      );
      return reply.status(200).send(result);
    }

    const parsedBody = PosterValidationRequestSchema.safeParse(request.body);
    if (!parsedBody.success) {
      throw new BadRequestException('El contenido base64 del póster es obligatorio y debe tener formato válido.');
    }

    const normalizedBase64 = parsedBody.data.base64Data.trim();
    const effectiveLimit = Math.min(
      parsedBody.data.maxSizeBytes ?? MAX_POSTER_IMAGE_BYTES,
      MAX_POSTER_IMAGE_BYTES,
    );
    if (normalizedBase64.length > Math.ceil((effectiveLimit * 4) / 3) + 64) {
      throw new PayloadTooLargeException('El archivo excede el tamaño máximo permitido (5 MB).');
    }

    const buffer = Buffer.from(normalizedBase64, 'base64');
    const result = await this.eventsService.validatePoster(buffer, parsedBody.data.maxSizeBytes);
    return reply.status(200).send(result);
  };

  validateAndUploadPoster = async (request: FastifyRequest, reply: FastifyReply) => {
    const uploaded = await readSingleMultipartImage(request, {
      maxBytes: MAX_POSTER_IMAGE_BYTES,
      maxBytesLabel: '5 MB',
      allowedFileFieldNames: ['file', 'poster', 'image'],
      allowedTextFieldNames: [],
    });
    const result = await this.eventsService.validateAndUploadPoster(uploaded.buffer, {
      maxSizeBytes: MAX_POSTER_IMAGE_BYTES,
      declaredMimeType: uploaded.declaredMimeType,
    });
    return reply.status(200).send(result);
  };

  approveEvent = async (request: FastifyRequest<WithParams>, reply: FastifyReply) => {
    const event = await this.eventsService.approveEvent(request.params.id, currentActor(request));
    return reply.status(200).send(this.mapper.toResponse(event));
  };

  rejectEvent = async (
    request: FastifyRequest<WithParams & { Body: EventRejectionRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const event = await this.eventsService.rejectEvent(request.params.id, request.body.reason, currentActor(request));
    return reply.status(200).send(this.mapper.toResponse(event));
  };

  registerToEvent = async (request: FastifyRequest<WithParams>, reply: FastifyReply) => {
    const registration = await this.eventsService.registerAttendee(request.params.id, currentActor(request));
    return reply.status(201).send(this.mapper.toRegistrationResponse(registration));
  };

  cancelMyRegistration = async (request: FastifyRequest<WithParams>, reply: FastifyReply) => {
    if (!this.eventsService.cancelAttendee) {
      throw new Error('cancelAttendee is required on IEventsService.');
    }
    await this.eventsService.cancelAttendee(request.params.id, currentActor(request));
    return reply.status(200).send({ message: 'Inscripción cancelada y cupo liberado exitosamente.' });
  };

  reportEvent = async (
    request: FastifyRequest<WithParams & { Body: EventReportCreationRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const reporter = currentActor(request);
    const report = this.mapper.toReportDomain(request.params.id, reporter.id, request.body);
    const created = await this.eventsService.reportEvent(report, reporter);
    return reply.status(201).send(this.mapper.toReportResponse(created));
  };

  exportCalendarIcs = async (request: FastifyRequest<WithParams>, reply: FastifyReply) => {
    const event = await this.eventsService.getEventById(request.params.id, request.actor);
    const baseOrigin = this.publicWebUrl?.trim().replace(/\/+$/, '');
    const icsContent = this.calendarGenerator.generateIcs({
      id: event.id!,
      title: event.title,
      description: event.description,
      location: `${event.buildingId} - ${event.specificLocation}`,
      modality: event.modality,
      startTime: event.startTime,
      endTime: event.endTime,
      status: event.status,
      sequence: Math.max(0, event.stateVersion ?? 0),
      lastModified: event.updatedAt,
      organizerName: event.organizerName,
      ...(baseOrigin ? { url: `${baseOrigin}/eventos/${event.id}` } : {}),
    });

    return reply
      .header('Content-Type', 'text/calendar; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="evento_${event.id}.ics"`)
      .status(200)
      .send(icsContent);
  };

  /**
   * Returns generic institutional OpenGraph metadata without querying or revealing
   * event existence, status, schedule, location, or media (SRS MC-EVT-RF-10 / D-09).
   * Absolute `ogUrl` and `ogImage` are emitted only when `PUBLIC_WEB_URL` is configured;
   * otherwise they are omitted explicitly instead of returning relative paths or invented domains.
   */
  getOpenGraphMetadata = async (request: FastifyRequest<WithParams>, reply: FastifyReply) => {
    const baseOrigin = this.publicWebUrl?.trim().replace(/\/+$/, '');

    return reply.status(200).send({
      ogTitle: 'ECI MyCampus — Actividad de la comunidad',
      ogDescription:
        'Inicia sesión con tu cuenta institucional de la Escuela Colombiana de Ingeniería para ver los detalles de esta actividad.',
      ogType: 'website',
      ...(baseOrigin
        ? {
            ogUrl: `${baseOrigin}/eventos/${request.params.id}`,
            ogImage: `${baseOrigin}/assets/default-event.png`,
          }
        : {}),
      ogSiteName: 'ECI MyCampus',
    });
  };
}

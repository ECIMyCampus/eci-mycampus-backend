import { STATUS_CODES } from 'node:http';
import { Prisma } from '@prisma/client';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from 'fastify-type-provider-zod';
import { AppException } from './app.exception';
import { buildErrorResponse, type ErrorResponseDTO } from './error.response.dto';

/** Textos propios de cada módulo: forman parte del contrato con el cliente (ADR-006). */
export interface ErrorMessages {
  validation: string;
  serialization: string;
  uniqueConflict: string;
  recordNotFound: string;
}

export const DEFAULT_ERROR_MESSAGES: ErrorMessages = {
  validation: 'La solicitud contiene datos inválidos.',
  serialization: 'Ocurrió un error inesperado.',
  uniqueConflict: 'El recurso ya existe o entra en conflicto con otro.',
  recordNotFound: 'El recurso solicitado no existe.',
};

/**
 * ÚNICO punto que traduce excepciones a HTTP. Se registra en el ámbito encapsulado
 * de cada módulo. Los controladores no contienen try/catch.
 */
export function registerErrorHandler(app: FastifyInstance, messages: ErrorMessages = DEFAULT_ERROR_MESSAGES): void {
  app.setErrorHandler((error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
    const body = toErrorResponse(error, request, messages);
    if (body.status >= 500) {
      request.log.error({ err: error }, 'Error no controlado');
    }
    return reply.status(body.status).send(body);
  });
}

export function registerNotFoundHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    const body = buildErrorResponse(404, 'Not Found', `Ruta ${request.method} ${request.url} no existe.`, request.url);
    return reply.status(404).send(body);
  });
}

function toErrorResponse(error: FastifyError, request: FastifyRequest, messages: ErrorMessages): ErrorResponseDTO {
  const path = request.url;

  // 4xx de dominio
  if (error instanceof AppException) {
    return buildErrorResponse(error.statusCode, error.error, error.message, path, undefined, error.code);
  }

  // 400: fallo de validación Zod en params / query / body
  if (hasZodFastifySchemaValidationErrors(error)) {
    const validationList = Array.isArray(error.validation) ? error.validation : [];
    const detalles = validationList.map((issue) => ({
      campo: [error.validationContext, ...String(issue.instancePath).split('/').filter(Boolean)].join('.'),
      mensaje: issue.message ?? 'Valor inválido',
    }));
    return buildErrorResponse(400, 'Bad Request', messages.validation, path, detalles.length > 0 ? detalles : undefined);
  }

  // 500: la respuesta no cumple su propio contrato (bug del servidor)
  if (isResponseSerializationError(error)) {
    return buildErrorResponse(500, 'Internal Server Error', messages.serialization, path);
  }

  // Restricciones de base de datos que se escapan por concurrencia
  const prismaCode = (error as { code?: string }).code;
  if (error instanceof Prisma.PrismaClientKnownRequestError || (typeof prismaCode === 'string' && prismaCode.startsWith('P'))) {
    if (prismaCode === 'P2002') {
      return buildErrorResponse(409, 'Conflict', messages.uniqueConflict, path);
    }
    if (prismaCode === 'P2025') {
      return buildErrorResponse(404, 'Not Found', messages.recordNotFound, path);
    }
  }

  // 413 / límites de multipart y tamaño de carga
  const fastifyErrorCode = (error as { code?: string }).code;
  if (
    fastifyErrorCode === 'FST_FILES_LIMIT' ||
    fastifyErrorCode === 'FST_PARTS_LIMIT' ||
    fastifyErrorCode === 'FST_FIELDS_LIMIT' ||
    fastifyErrorCode === 'FST_INVALID_MULTIPART_CONTENT_TYPE' ||
    fastifyErrorCode === 'FST_MP_PREMATURE_CLOSE'
  ) {
    return buildErrorResponse(
      400,
      'Bad Request',
      'La solicitud multipart es inválida, está truncada o supera los límites de campos/archivos permitidos.',
      path,
      undefined,
      'INVALID_MULTIPART_REQUEST',
    );
  }

  if (error.statusCode === 413 || fastifyErrorCode === 'FST_REQ_FILE_TOO_LARGE') {
    return buildErrorResponse(
      413,
      'Payload Too Large',
      'El archivo excede el tamaño máximo permitido.',
      path,
      undefined,
      'PAYLOAD_TOO_LARGE',
    );
  }

  // 4xx propios de Fastify (JSON malformado, content-type...)
  if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
    return buildErrorResponse(error.statusCode, STATUS_CODES[error.statusCode] ?? 'Bad Request', error.message, path);
  }

  // Fallback 500: nunca se filtra el mensaje interno
  return buildErrorResponse(500, 'Internal Server Error', 'Ocurrió un error inesperado.', path);
}

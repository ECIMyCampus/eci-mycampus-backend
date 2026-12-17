import type { Readable } from 'node:stream';
import type { FastifyRequest } from 'fastify';
import { BadRequestException, PayloadTooLargeException } from '../errors/app.exception';

export interface MultipartImagePayload {
  buffer: Buffer;
  declaredMimeType: string;
  fields: Record<string, string>;
}

export interface ReadMultipartImageOptions {
  maxBytes: number;
  maxBytesLabel?: string;
  allowedFileFieldNames?: readonly string[];
  allowedTextFieldNames?: readonly string[];
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    return String((err as { message?: unknown }).message ?? '');
  }
  return '';
}

function isMalformedMultipartError(err: unknown): boolean {
  const code = getErrorCode(err);
  if (
    code === 'FST_FILES_LIMIT' ||
    code === 'FST_PARTS_LIMIT' ||
    code === 'FST_FIELDS_LIMIT' ||
    code === 'FST_INVALID_MULTIPART_CONTENT_TYPE' ||
    code === 'FST_INVALID_JSON_FIELD_ERROR' ||
    code === 'FST_PROTO_VIOLATION' ||
    code === 'FST_MP_PREMATURE_CLOSE' ||
    code === 'ERR_STREAM_PREMATURE_CLOSE'
  ) {
    return true;
  }

  const message = getErrorMessage(err).toLowerCase();
  return (
    message.includes('unexpected end') ||
    message.includes('terminated early') ||
    message.includes('malformed part header') ||
    message.includes('boundary not found')
  );
}

/**
 * Safely drains or destroys a rejected multipart stream so backpressure or
 * unconsumed socket chunks do not leak descriptors or crash event loops.
 */
async function discardStream(stream: Readable): Promise<void> {
  try {
    stream.on('error', () => undefined);
    if (!stream.destroyed && !stream.readableEnded) {
      stream.resume();
    }
  } catch {
    // Best-effort cleanup of rejected stream.
  }
}

/**
 * Streams a single multipart image upload with a hard byte ceiling so oversized
 * payloads fail fast with HTTP 413 without buffering unbounded data in memory.
 */
export async function readSingleMultipartImage(
  request: FastifyRequest,
  options: ReadMultipartImageOptions,
): Promise<MultipartImagePayload> {
  if (!request.isMultipart()) {
    throw new BadRequestException('La solicitud debe enviarse como multipart/form-data.');
  }

  const sizeLabel = options.maxBytesLabel ?? `${Math.round((options.maxBytes / (1024 * 1024)) * 10) / 10} MB`;
  const fields: Record<string, string> = {};
  let fileBuffer: Buffer | null = null;
  let declaredMimeType = '';
  let fileCount = 0;

  const parts = request.parts({
    limits: {
      fileSize: options.maxBytes,
      files: 2,
      fields: 10,
      parts: 12,
      headerPairs: 100,
    },
  });

  try {
    for await (const part of parts) {
      if (part.type === 'field') {
        if (part.fieldnameTruncated || part.valueTruncated) {
          throw new BadRequestException('El campo multipart excede el tamaño permitido o está truncado.');
        }
        if (options.allowedTextFieldNames && !options.allowedTextFieldNames.includes(part.fieldname)) {
          throw new BadRequestException(`Campo inesperado en la solicitud multipart: ${part.fieldname}.`);
        }
        if (typeof part.value !== 'string') {
          throw new BadRequestException(`Valor inválido para el campo multipart: ${part.fieldname}.`);
        }
        fields[part.fieldname] = part.value;
        continue;
      }

      fileCount += 1;
      if (fileCount > 1) {
        await discardStream(part.file);
        throw new BadRequestException('Solo se permite adjuntar un archivo de imagen por solicitud.');
      }

      if (options.allowedFileFieldNames && options.allowedFileFieldNames.length > 0) {
        if (!options.allowedFileFieldNames.includes(part.fieldname)) {
          await discardStream(part.file);
          throw new BadRequestException(`Campo de archivo no permitido: ${part.fieldname}.`);
        }
      }

      declaredMimeType = part.mimetype;
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      try {
        for await (const rawChunk of part.file) {
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          totalBytes += chunk.byteLength;
          if (totalBytes > options.maxBytes || part.file.truncated) {
            await discardStream(part.file);
            throw new PayloadTooLargeException(`La imagen excede el tamaño máximo permitido (${sizeLabel}).`);
          }
          chunks.push(chunk);
        }
      } catch (streamError) {
        await discardStream(part.file);
        throw streamError;
      }

      if (part.file.truncated) {
        throw new PayloadTooLargeException(`La imagen excede el tamaño máximo permitido (${sizeLabel}).`);
      }

      fileBuffer = Buffer.concat(chunks, totalBytes);
    }
  } catch (error) {
    await parts.return?.(undefined).catch(() => undefined);
    if (!request.raw.destroyed && !request.raw.readableEnded) {
      request.raw.resume();
    }

    if (error instanceof BadRequestException || error instanceof PayloadTooLargeException) {
      throw error;
    }

    // Evaluate structural/count limit errors BEFORE statusCode === 413 because
    // @fastify/multipart assigns HTTP 413 to FST_FILES_LIMIT / FST_PARTS_LIMIT / FST_FIELDS_LIMIT.
    if (isMalformedMultipartError(error)) {
      throw new BadRequestException(
        'La solicitud multipart es inválida, está truncada o contiene elementos inesperados.',
      );
    }

    const code = getErrorCode(error);
    const statusCode =
      typeof error === 'object' && error !== null && 'statusCode' in error
        ? (error as { statusCode?: unknown }).statusCode
        : undefined;

    if (statusCode === 413 || code === 'FST_REQ_FILE_TOO_LARGE') {
      throw new PayloadTooLargeException(`La imagen excede el tamaño máximo permitido (${sizeLabel}).`);
    }

    throw new BadRequestException('No fue posible procesar el contenido multipart enviado.');
  }

  if (!fileBuffer || fileBuffer.byteLength === 0) {
    throw new BadRequestException('El archivo de imagen es obligatorio y no puede estar vacío.');
  }

  return {
    buffer: fileBuffer,
    declaredMimeType,
    fields,
  };
}

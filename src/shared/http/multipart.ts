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
  allowedFieldNames?: readonly string[];
}

function getFastifyErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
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

  try {
    const parts = request.parts({
      limits: {
        fileSize: options.maxBytes,
        files: 2,
        fields: 10,
        parts: 12,
        headerPairs: 100,
      },
    });

    for await (const part of parts) {
      if (part.type === 'field') {
        if (typeof part.value === 'string') {
          fields[part.fieldname] = part.value;
        }
        continue;
      }

      fileCount += 1;
      if (fileCount > 1) {
        part.file.resume();
        throw new BadRequestException('Solo se permite adjuntar un archivo de imagen por solicitud.');
      }

      if (options.allowedFieldNames && options.allowedFieldNames.length > 0) {
        if (!options.allowedFieldNames.includes(part.fieldname)) {
          part.file.resume();
          throw new BadRequestException(`Campo de archivo no permitido: ${part.fieldname}.`);
        }
      }

      declaredMimeType = part.mimetype;
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      for await (const rawChunk of part.file) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        totalBytes += chunk.byteLength;
        if (totalBytes > options.maxBytes || part.file.truncated) {
          part.file.resume();
          throw new PayloadTooLargeException(`La imagen excede el tamaño máximo permitido (${sizeLabel}).`);
        }
        chunks.push(chunk);
      }

      if (part.file.truncated) {
        throw new PayloadTooLargeException(`La imagen excede el tamaño máximo permitido (${sizeLabel}).`);
      }

      fileBuffer = Buffer.concat(chunks, totalBytes);
    }
  } catch (error) {
    if (error instanceof BadRequestException || error instanceof PayloadTooLargeException) {
      throw error;
    }
    const code = getFastifyErrorCode(error);
    const statusCode =
      typeof error === 'object' && error !== null && 'statusCode' in error
        ? (error as { statusCode?: unknown }).statusCode
        : undefined;

    if (statusCode === 413 || code === 'FST_REQ_FILE_TOO_LARGE') {
      throw new PayloadTooLargeException(`La imagen excede el tamaño máximo permitido (${sizeLabel}).`);
    }
    if (
      code === 'FST_FILES_LIMIT' ||
      code === 'FST_PARTS_LIMIT' ||
      code === 'FST_FIELDS_LIMIT' ||
      code === 'FST_INVALID_MULTIPART_CONTENT_TYPE' ||
      code === 'FST_PROTO_VIOLATION'
    ) {
      throw new BadRequestException('Solicitud multipart inválida o con demasiados elementos.');
    }
    throw error;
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

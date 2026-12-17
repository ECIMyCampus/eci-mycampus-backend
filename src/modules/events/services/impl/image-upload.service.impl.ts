import {
  generateSafeImageObjectKey,
  MAX_POSTER_IMAGE_BYTES,
  type BlobStoragePort,
} from '../../../../shared/application/blob-storage';
import type {
  DetectedImageFormat,
  ImageProcessorPort,
  ProcessedImageResult,
} from '../../../../shared/application/image-processor';
import {
  BadGatewayException,
  BadRequestException,
  PayloadTooLargeException,
} from '../../../../shared/errors/app.exception';
import type {
  IImageUploadService,
  PosterUploadValidationResult,
  PosterValidationOptions,
  PosterValidationResult,
} from '../image-upload.service';

export interface ImageUploadServiceDeps {
  imageProcessor?: ImageProcessorPort;
  blobStorage?: BlobStoragePort;
}

export class ImageUploadServiceImpl implements IImageUploadService {
  static readonly MAX_DEFAULT_SIZE = MAX_POSTER_IMAGE_BYTES;

  private readonly imageProcessor?: ImageProcessorPort;
  private readonly blobStorage?: BlobStoragePort;

  constructor(deps: ImageUploadServiceDeps = {}) {
    this.imageProcessor = deps.imageProcessor;
    this.blobStorage = deps.blobStorage;
  }

  validateImageBytes(buffer: Buffer): PosterValidationResult {
    if (!buffer || buffer.length < 4) {
      throw new BadRequestException('Archivo de imagen inválido o demasiado pequeño.');
    }

    const headText = buffer
      .subarray(0, 512)
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .trimStart()
      .toLowerCase();

    if (
      headText.startsWith('<svg') ||
      headText.startsWith('<?xml') ||
      headText.startsWith('<!doctype') ||
      headText.startsWith('<html')
    ) {
      throw new BadRequestException('Formato SVG o HTML no permitido (RNF-SEG-07). Solo JPG, PNG o WebP reales.');
    }

    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return { isValid: true, detectedFormat: 'JPEG', fileSizeBytes: buffer.length };
    }

    if (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return { isValid: true, detectedFormat: 'PNG', fileSizeBytes: buffer.length };
    }

    if (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return { isValid: true, detectedFormat: 'WEBP', fileSizeBytes: buffer.length };
    }

    throw new BadRequestException('La imagen no corresponde a un formato válido. Solo se permite JPG, PNG o WebP.');
  }

  assertValidImage(buffer: Buffer, maxSizeBytes = ImageUploadServiceImpl.MAX_DEFAULT_SIZE): DetectedImageFormat {
    const effectiveLimit = Math.min(maxSizeBytes, ImageUploadServiceImpl.MAX_DEFAULT_SIZE);
    if (buffer.length > effectiveLimit) {
      throw new PayloadTooLargeException(
        `La imagen (${(buffer.length / 1024 / 1024).toFixed(2)} MB) excede el límite permitido de ${(effectiveLimit / 1024 / 1024).toFixed(1)} MB.`,
      );
    }

    const result = this.validateImageBytes(buffer);
    return result.detectedFormat;
  }

  async validateAndSanitizePoster(
    buffer: Buffer,
    options: PosterValidationOptions = {},
  ): Promise<ProcessedImageResult & PosterValidationResult> {
    const maxBytes = Math.min(
      options.maxSizeBytes ?? ImageUploadServiceImpl.MAX_DEFAULT_SIZE,
      ImageUploadServiceImpl.MAX_DEFAULT_SIZE,
    );

    if (!this.imageProcessor) {
      const detectedFormat = this.assertValidImage(buffer, maxBytes);
      const mimeType =
        detectedFormat === 'JPEG' ? 'image/jpeg' : detectedFormat === 'PNG' ? 'image/png' : 'image/webp';
      const extension = detectedFormat === 'JPEG' ? 'jpg' : detectedFormat === 'PNG' ? 'png' : 'webp';
      return {
        buffer,
        mimeType,
        detectedFormat,
        extension,
        width: 1,
        height: 1,
        sizeBytes: buffer.length,
        isValid: true,
        fileSizeBytes: buffer.length,
      };
    }

    const processed = await this.imageProcessor.process(buffer, {
      maxBytes,
      declaredMimeType: options.declaredMimeType,
    });

    return {
      ...processed,
      isValid: true,
      fileSizeBytes: processed.sizeBytes,
    };
  }

  async uploadPoster(
    buffer: Buffer,
    options: PosterValidationOptions = {},
  ): Promise<PosterUploadValidationResult> {
    if (!this.imageProcessor || !this.blobStorage) {
      throw new BadGatewayException('El almacenamiento multimedia de pósters no está configurado.');
    }

    const processed = await this.imageProcessor.process(buffer, {
      maxBytes: Math.min(
        options.maxSizeBytes ?? ImageUploadServiceImpl.MAX_DEFAULT_SIZE,
        ImageUploadServiceImpl.MAX_DEFAULT_SIZE,
      ),
      declaredMimeType: options.declaredMimeType,
    });

    const objectKey = generateSafeImageObjectKey(processed.mimeType);
    const uploaded = await this.blobStorage.upload({
      container: 'posters',
      objectKey,
      data: processed.buffer,
      contentType: processed.mimeType,
    });

    return {
      valid: true,
      posterUrl: uploaded.url,
      mimeType: processed.mimeType,
      sizeBytes: processed.sizeBytes,
      width: processed.width,
      height: processed.height,
    };
  }
}

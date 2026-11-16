import { BadRequestException } from '../../../../shared/errors/app.exception';
import type { IImageUploadService, PosterValidationResult } from '../image-upload.service';

/**
 * Validador estricto de magic bytes (firmas binarias) para imágenes (RNF-SEG-07).
 * Previene la subida de ejecutables, scripts o archivos maliciosos camuflados con extensión .png o .jpg.
 */
export class ImageUploadServiceImpl implements IImageUploadService {
  private static readonly MAX_DEFAULT_SIZE = 5 * 1024 * 1024; // 5 MB

  validateImageBytes(buffer: Buffer): PosterValidationResult {
    const size = buffer.length;
    if (size < 12) {
      return { isValid: false, detectedFormat: 'UNKNOWN', fileSizeBytes: size };
    }

    // JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return { isValid: true, detectedFormat: 'JPEG', fileSizeBytes: size };
    }

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return { isValid: true, detectedFormat: 'PNG', fileSizeBytes: size };
    }

    // WebP: RIFF (bytes 0..3) ... WEBP (bytes 8..11)
    if (
      buffer[0] === 0x52 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x46 &&
      buffer[8] === 0x57 &&
      buffer[9] === 0x45 &&
      buffer[10] === 0x42 &&
      buffer[11] === 0x50
    ) {
      return { isValid: true, detectedFormat: 'WEBP', fileSizeBytes: size };
    }

    return { isValid: false, detectedFormat: 'UNKNOWN', fileSizeBytes: size };
  }

  assertValidImage(buffer: Buffer, maxSizeBytes = ImageUploadServiceImpl.MAX_DEFAULT_SIZE): 'JPEG' | 'PNG' | 'WEBP' {
    if (buffer.length > maxSizeBytes) {
      throw new BadRequestException(
        `El tamaño del archivo (${(buffer.length / (1024 * 1024)).toFixed(2)} MB) supera el límite máximo permitido (${maxSizeBytes / (1024 * 1024)} MB).`,
      );
    }

    const result = this.validateImageBytes(buffer);
    if (!result.isValid || result.detectedFormat === 'UNKNOWN') {
      throw new BadRequestException(
        'El archivo subido no corresponde a un formato de imagen permitido (JPEG, PNG, WebP) según su firma binaria (RNF-SEG-07).',
      );
    }

    return result.detectedFormat;
  }
}

import type { AllowedImageMimeType } from '../../../shared/application/blob-storage';
import type { DetectedImageFormat, ProcessedImageResult } from '../../../shared/application/image-processor';

export interface PosterValidationResult {
  isValid: boolean;
  detectedFormat: DetectedImageFormat;
  fileSizeBytes: number;
}

export interface PosterUploadValidationResult {
  valid: true;
  posterUrl: string;
  mimeType: AllowedImageMimeType;
  sizeBytes: number;
  width: number;
  height: number;
}

export interface PosterValidationOptions {
  maxSizeBytes?: number;
  declaredMimeType?: string;
}

export interface IImageUploadService {
  validateImageBytes(buffer: Buffer): PosterValidationResult;
  assertValidImage(buffer: Buffer, maxSizeBytes?: number): DetectedImageFormat;
  validateAndSanitizePoster(
    buffer: Buffer,
    options?: PosterValidationOptions,
  ): Promise<ProcessedImageResult & PosterValidationResult>;
  uploadPoster(buffer: Buffer, options?: PosterValidationOptions): Promise<PosterUploadValidationResult>;
}

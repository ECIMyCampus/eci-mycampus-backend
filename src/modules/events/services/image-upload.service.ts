export interface PosterValidationResult {
  isValid: boolean;
  detectedFormat: 'JPEG' | 'PNG' | 'WEBP' | 'UNKNOWN';
  fileSizeBytes: number;
}

export interface IImageUploadService {
  validateImageBytes(buffer: Buffer): PosterValidationResult;
  assertValidImage(buffer: Buffer, maxSizeBytes?: number): 'JPEG' | 'PNG' | 'WEBP';
}

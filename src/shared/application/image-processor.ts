import type { AllowedImageMimeType } from './blob-storage';

export type DetectedImageFormat = 'JPEG' | 'PNG' | 'WEBP';

export interface ProcessImageOptions {
  maxBytes: number;
  declaredMimeType?: string;
}

export interface ProcessedImageResult {
  buffer: Buffer;
  mimeType: AllowedImageMimeType;
  detectedFormat: DetectedImageFormat;
  extension: 'jpg' | 'png' | 'webp';
  width: number;
  height: number;
  sizeBytes: number;
}

export interface ImageProcessorPort {
  process(input: Buffer, options: ProcessImageOptions): Promise<ProcessedImageResult>;
}

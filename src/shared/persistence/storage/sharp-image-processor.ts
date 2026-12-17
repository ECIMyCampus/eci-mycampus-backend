import sharp, { type OutputInfo } from 'sharp';
import type { AllowedImageMimeType } from '../../application/blob-storage';
import type {
  DetectedImageFormat,
  ImageProcessorPort,
  ProcessImageOptions,
  ProcessedImageResult,
} from '../../application/image-processor';
import { BadRequestException, PayloadTooLargeException } from '../../errors/app.exception';

const MAX_INPUT_PIXELS = 25_000_000;
const JPEG_MIME_ALIASES = new Set(['image/jpeg', 'image/jpg', 'image/pjpeg']);

const FORMAT_DETAILS: Record<
  DetectedImageFormat,
  { mimeType: AllowedImageMimeType; extension: 'jpg' | 'png' | 'webp' }
> = {
  JPEG: { mimeType: 'image/jpeg', extension: 'jpg' },
  PNG: { mimeType: 'image/png', extension: 'png' },
  WEBP: { mimeType: 'image/webp', extension: 'webp' },
};

function normalizeDeclaredMimeType(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.split(';', 1)[0]?.trim().toLowerCase();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function isDangerousDeclaredMime(declared: string): boolean {
  return (
    declared.includes('svg') ||
    declared.includes('xml') ||
    declared.includes('html') ||
    declared.includes('javascript') ||
    declared.includes('pdf') ||
    declared.startsWith('text/')
  );
}

function declaredMimeMatchesFormat(declared: string, format: DetectedImageFormat): boolean {
  if (declared === 'application/octet-stream') {
    return true;
  }
  if (format === 'JPEG') {
    return JPEG_MIME_ALIASES.has(declared);
  }
  if (format === 'PNG') {
    return declared === 'image/png';
  }
  return declared === 'image/webp';
}

function looksLikeSvgOrActiveText(buf: Buffer): boolean {
  const sample = buf
    .subarray(0, 512)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();

  return (
    sample.startsWith('<svg') ||
    sample.startsWith('<?xml') ||
    sample.startsWith('<!doctype svg') ||
    sample.startsWith('<!doctype html') ||
    sample.startsWith('<html') ||
    sample.startsWith('<script')
  );
}

function detectMagicByteFormat(buf: Buffer): DetectedImageFormat | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'JPEG';
  }

  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'PNG';
  }

  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'WEBP';
  }

  return null;
}

function mapSharpFormat(format: string | undefined): DetectedImageFormat | null {
  if (format === 'jpeg') return 'JPEG';
  if (format === 'png') return 'PNG';
  if (format === 'webp') return 'WEBP';
  return null;
}

/**
 * Validates, decodes and re-encodes raster images (JPEG/PNG/WebP) with sharp,
 * rejecting SVG/HTML/fake MIME payloads and stripping 100% of EXIF/GPS/XMP metadata.
 */
export class SharpImageProcessor implements ImageProcessorPort {
  async process(input: Buffer, options: ProcessImageOptions): Promise<ProcessedImageResult> {
    if (!Buffer.isBuffer(input) || input.byteLength === 0) {
      throw new BadRequestException('El archivo de imagen está vacío.');
    }

    if (input.byteLength > options.maxBytes) {
      throw new PayloadTooLargeException(
        `La imagen (${(input.byteLength / (1024 * 1024)).toFixed(2)} MB) excede el límite permitido de ${(options.maxBytes / (1024 * 1024)).toFixed(1)} MB.`,
      );
    }

    const declaredMime = normalizeDeclaredMimeType(options.declaredMimeType);
    if (declaredMime) {
      if (isDangerousDeclaredMime(declaredMime)) {
        throw new BadRequestException('Formato SVG o texto activo no permitido. Solo JPG, PNG o WebP.');
      }
      if (
        declaredMime !== 'application/octet-stream' &&
        !JPEG_MIME_ALIASES.has(declaredMime) &&
        declaredMime !== 'image/png' &&
        declaredMime !== 'image/webp'
      ) {
        throw new BadRequestException('Tipo MIME no permitido. Solo se aceptan imágenes JPG, PNG o WebP.');
      }
    }

    if (looksLikeSvgOrActiveText(input)) {
      throw new BadRequestException('No se permiten archivos SVG, XML ni HTML. Solo imágenes reales JPG, PNG o WebP.');
    }

    const magicFormat = detectMagicByteFormat(input);
    if (!magicFormat) {
      throw new BadRequestException('La imagen no corresponde a un formato válido. Solo se permite JPG, PNG o WebP.');
    }

    if (declaredMime && !declaredMimeMatchesFormat(declaredMime, magicFormat)) {
      throw new BadRequestException('El tipo MIME declarado no coincide con el contenido real de la imagen.');
    }

    let sharpFormat: DetectedImageFormat;
    try {
      const metadata = await sharp(input, {
        failOn: 'error',
        limitInputPixels: MAX_INPUT_PIXELS,
        sequentialRead: true,
      }).metadata();

      const detected = mapSharpFormat(metadata.format);
      if (
        !detected ||
        detected !== magicFormat ||
        typeof metadata.width !== 'number' ||
        metadata.width < 1 ||
        typeof metadata.height !== 'number' ||
        metadata.height < 1
      ) {
        throw new BadRequestException('El contenido de la imagen está corrupto o no es un JPG, PNG o WebP válido.');
      }
      sharpFormat = detected;
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof PayloadTooLargeException) {
        throw error;
      }
      throw new BadRequestException('No se pudo decodificar la imagen como un archivo JPG, PNG o WebP válido.');
    }

    let outputBuffer: Buffer;
    let outputInfo: OutputInfo;
    try {
      // `.rotate()` bakes EXIF orientation into pixels; omitting `.withMetadata()` / `.keepMetadata()`
      // instructs libvips/sharp to strip EXIF, GPS, IPTC and XMP metadata on re-encoding.
      const pipeline = sharp(input, {
        failOn: 'error',
        limitInputPixels: MAX_INPUT_PIXELS,
        sequentialRead: true,
      }).rotate();

      if (sharpFormat === 'JPEG') {
        pipeline.jpeg({ quality: 88, mozjpeg: false });
      } else if (sharpFormat === 'PNG') {
        pipeline.png({ compressionLevel: 9 });
      } else {
        pipeline.webp({ quality: 88 });
      }

      const encoded = await pipeline.toBuffer({ resolveWithObject: true });
      outputBuffer = encoded.data;
      outputInfo = encoded.info;
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof PayloadTooLargeException) {
        throw error;
      }
      throw new BadRequestException('No se pudo procesar ni sanear la imagen proporcionada.');
    }

    if (outputBuffer.byteLength > options.maxBytes) {
      throw new PayloadTooLargeException(
        `La imagen procesada (${(outputBuffer.byteLength / (1024 * 1024)).toFixed(2)} MB) excede el límite permitido.`,
      );
    }

    const details = FORMAT_DETAILS[sharpFormat];
    return {
      buffer: outputBuffer,
      mimeType: details.mimeType,
      detectedFormat: sharpFormat,
      extension: details.extension,
      width: outputInfo.width,
      height: outputInfo.height,
      sizeBytes: outputBuffer.byteLength,
    };
  }
}

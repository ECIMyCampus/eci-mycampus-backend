import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { MAX_POSTER_IMAGE_BYTES, MAX_PROFILE_PHOTO_BYTES } from '../../src/shared/application/blob-storage';
import { BadRequestException, PayloadTooLargeException } from '../../src/shared/errors/app.exception';
import { SharpImageProcessor } from '../../src/shared/persistence/storage/sharp-image-processor';

async function createSampleImage(
  format: 'jpeg' | 'png' | 'webp',
  options?: { width?: number; height?: number; withExif?: boolean },
): Promise<Buffer> {
  const width = options?.width ?? 120;
  const height = options?.height ?? 80;

  let pipeline = sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 24, g: 94, b: 170 },
    },
  });

  if (options?.withExif) {
    pipeline = pipeline.withExif({
      IFD0: {
        Make: 'ECI-Secret-Device',
        Software: 'SecretCameraApp 2.0',
      },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '4 38 10',
        GPSLongitudeRef: 'W',
        GPSLongitude: '74 2 35',
      },
    });
  }

  if (format === 'jpeg') {
    return pipeline.jpeg({ quality: 85 }).toBuffer();
  }
  if (format === 'png') {
    return pipeline.png().toBuffer();
  }
  return pipeline.webp({ quality: 85 }).toBuffer();
}

describe('SharpImageProcessor (Decodificación real y limpieza EXIF/GPS)', () => {
  const processor = new SharpImageProcessor();

  it('decodifica JPEG con EXIF/GPS y elimina el 100% de metadatos sensibles manteniendo dimensiones reales', async () => {
    const rawWithExif = await createSampleImage('jpeg', { width: 160, height: 90, withExif: true });
    const rawMetadata = await sharp(rawWithExif).metadata();
    expect(rawMetadata.exif).toBeDefined();
    expect(rawWithExif.includes(Buffer.from('ECI-Secret-Device'))).toBe(true);

    const result = await processor.process(rawWithExif, {
      maxBytes: MAX_POSTER_IMAGE_BYTES,
      declaredMimeType: 'image/jpeg',
    });

    expect(result.detectedFormat).toBe('JPEG');
    expect(result.mimeType).toBe('image/jpeg');
    expect(result.extension).toBe('jpg');
    expect(result.width).toBe(160);
    expect(result.height).toBe(90);
    expect(result.sizeBytes).toBe(result.buffer.byteLength);
    expect(result.buffer.includes(Buffer.from('ECI-Secret-Device'))).toBe(false);
    expect(result.buffer.includes(Buffer.from('SecretCameraApp'))).toBe(false);

    const cleanedMetadata = await sharp(result.buffer).metadata();
    expect(cleanedMetadata.format).toBe('jpeg');
    expect(cleanedMetadata.exif).toBeUndefined();
    expect(cleanedMetadata.iptc).toBeUndefined();
    expect(cleanedMetadata.xmp).toBeUndefined();
  });

  it('decodifica PNG y WebP eliminando metadatos embebidos', async () => {
    const pngRaw = await createSampleImage('png', { width: 64, height: 64 });
    const pngResult = await processor.process(pngRaw, {
      maxBytes: MAX_PROFILE_PHOTO_BYTES,
      declaredMimeType: 'image/png',
    });
    expect(pngResult.detectedFormat).toBe('PNG');
    expect(pngResult.mimeType).toBe('image/png');
    expect(pngResult.width).toBe(64);
    expect(pngResult.height).toBe(64);

    const webpWithExif = await createSampleImage('webp', { width: 80, height: 50, withExif: true });
    expect((await sharp(webpWithExif).metadata()).exif).toBeDefined();
    const webpResult = await processor.process(webpWithExif, {
      maxBytes: MAX_PROFILE_PHOTO_BYTES,
      declaredMimeType: 'image/webp',
    });
    expect(webpResult.detectedFormat).toBe('WEBP');
    expect(webpResult.mimeType).toBe('image/webp');
    expect((await sharp(webpResult.buffer).metadata()).exif).toBeUndefined();
  });

  it('rechaza SVG, XML, HTML y ejecutables incluso con MIME falso image/jpeg (400)', async () => {
    const svgBuffer = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    await expect(
      processor.process(svgBuffer, { maxBytes: MAX_POSTER_IMAGE_BYTES, declaredMimeType: 'image/svg+xml' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      processor.process(svgBuffer, { maxBytes: MAX_POSTER_IMAGE_BYTES, declaredMimeType: 'image/jpeg' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const bomSvgBuffer = Buffer.from('\uFEFF   <?xml version="1.0"?><svg></svg>');
    await expect(
      processor.process(bomSvgBuffer, { maxBytes: MAX_POSTER_IMAGE_BYTES, declaredMimeType: 'image/png' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const exeBytes = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
    await expect(
      processor.process(exeBytes, { maxBytes: MAX_POSTER_IMAGE_BYTES, declaredMimeType: 'image/jpeg' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rechaza cabeceras truncadas o MIME incongruente con la firma real (400)', async () => {
    const fake12BytePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    await expect(
      processor.process(fake12BytePng, { maxBytes: MAX_POSTER_IMAGE_BYTES, declaredMimeType: 'image/png' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const realPng = await createSampleImage('png');
    await expect(
      processor.process(realPng, { maxBytes: MAX_POSTER_IMAGE_BYTES, declaredMimeType: 'image/jpeg' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('aplica límite estricto de bytes devolviendo 413 PayloadTooLargeException al superarlo', async () => {
    const validPng = await createSampleImage('png', { width: 20, height: 20 });
    await expect(
      processor.process(validPng, { maxBytes: validPng.byteLength - 1, declaredMimeType: 'image/png' }),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);

    await expect(
      processor.process(Buffer.alloc(0), { maxBytes: MAX_POSTER_IMAGE_BYTES }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import {
  assertValidManagedObjectKey,
  extractManagedObjectFromUrlTail,
  type BlobContainerKind,
  type BlobStoragePort,
  type ManagedBlobReference,
  type StoredBlobContent,
  type UploadBlobObjectInput,
  type UploadedBlobObject,
} from '../../src/shared/application/blob-storage';

export async function createRealImageBuffer(
  format: 'jpeg' | 'png' | 'webp',
  options?: { width?: number; height?: number; withExif?: boolean },
): Promise<Buffer> {
  let pipeline = sharp({
    create: {
      width: options?.width ?? 32,
      height: options?.height ?? 24,
      channels: 3,
      background: { r: 40, g: 120, b: 200 },
    },
  });

  if (options?.withExif) {
    pipeline = pipeline.withExif({
      IFD0: { Make: 'TestCamera', Software: 'GPSApp' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '4 36 0' },
    });
  }

  if (format === 'jpeg') return pipeline.jpeg({ quality: 80 }).toBuffer();
  if (format === 'png') return pipeline.png().toBuffer();
  return pipeline.webp({ quality: 80 }).toBuffer();
}

export function buildMultipartImagePayload(input: {
  fileBuffer: Buffer;
  mimeType?: string;
  filename?: string;
  fieldName?: string;
  fields?: Record<string, string>;
}): { payload: Buffer; contentType: string } {
  const boundary = `----ecimycampus-${randomUUID().replace(/-/g, '')}`;
  const chunks: Buffer[] = [];

  if (input.fields) {
    for (const [key, value] of Object.entries(input.fields)) {
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
          'utf8',
        ),
      );
    }
  }

  const fieldName = input.fieldName ?? 'file';
  const filename = input.filename ?? 'upload.bin';
  const mimeType = input.mimeType ?? 'application/octet-stream';

  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
      'utf8',
    ),
  );
  chunks.push(input.fileBuffer);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));

  return {
    payload: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export class InMemoryBlobStorageAdapter implements BlobStoragePort {
  readonly objects = new Map<string, StoredBlobContent>();
  readonly deletedKeys: string[] = [];
  failNextUploadError: Error | null = null;
  failNextDeleteError: Error | null = null;
  private readonly baseUrl = 'https://storage.ecimycampus.test';
  private readonly containerMap = new Map<string, BlobContainerKind>([
    ['posters', 'posters'],
    ['avatars', 'avatars'],
  ]);

  private mapKey(container: BlobContainerKind, objectKey: string): string {
    return `${container}/${objectKey}`;
  }

  async upload(input: UploadBlobObjectInput): Promise<UploadedBlobObject> {
    if (this.failNextUploadError) {
      const err = this.failNextUploadError;
      this.failNextUploadError = null;
      throw err;
    }
    assertValidManagedObjectKey(input.objectKey);
    this.objects.set(this.mapKey(input.container, input.objectKey), {
      data: Buffer.from(input.data),
      contentType: input.contentType,
      sizeBytes: input.data.byteLength,
    });
    return {
      container: input.container,
      objectKey: input.objectKey,
      url: `${this.baseUrl}/${input.container}/${input.objectKey}`,
      contentType: input.contentType,
      sizeBytes: input.data.byteLength,
    };
  }

  async delete(container: BlobContainerKind, objectKey: string): Promise<boolean> {
    if (this.failNextDeleteError) {
      const err = this.failNextDeleteError;
      this.failNextDeleteError = null;
      throw err;
    }
    assertValidManagedObjectKey(objectKey);
    const fullKey = this.mapKey(container, objectKey);
    this.deletedKeys.push(fullKey);
    return this.objects.delete(fullKey);
  }

  async exists(container: BlobContainerKind, objectKey: string): Promise<boolean> {
    return this.objects.has(this.mapKey(container, objectKey));
  }

  async download(container: BlobContainerKind, objectKey: string): Promise<StoredBlobContent | null> {
    return this.objects.get(this.mapKey(container, objectKey)) ?? null;
  }

  resolveManagedObject(url: string | null | undefined): ManagedBlobReference | null {
    return extractManagedObjectFromUrlTail(url, this.containerMap, this.baseUrl);
  }
}

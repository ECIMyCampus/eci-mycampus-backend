import { randomUUID } from 'node:crypto';

export const MAX_POSTER_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_PROFILE_PHOTO_BYTES = 2 * 1024 * 1024;

export const ALLOWED_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

export type BlobContainerKind = 'posters' | 'avatars';

export const MIME_TYPE_TO_EXTENSION: Record<AllowedImageMimeType, 'jpg' | 'png' | 'webp'> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const STRICT_MANAGED_OBJECT_KEY_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/i;

/**
 * Generates an opaque, cryptographically random object key without any client
 * filename fragments or user identifiers.
 */
export function generateSafeImageObjectKey(mimeType: AllowedImageMimeType): string {
  const ext = MIME_TYPE_TO_EXTENSION[mimeType];
  return `${randomUUID()}.${ext}`;
}

export function isValidManagedObjectKey(objectKey: string): boolean {
  if (!objectKey || objectKey.includes('..') || objectKey.includes('/') || objectKey.includes('\\')) {
    return false;
  }
  return STRICT_MANAGED_OBJECT_KEY_RE.test(objectKey);
}

export function assertValidManagedObjectKey(objectKey: string): void {
  if (!isValidManagedObjectKey(objectKey)) {
    throw new Error(`Unsafe or invalid managed blob object key: ${objectKey}`);
  }
}

export interface UploadBlobObjectInput {
  container: BlobContainerKind;
  objectKey: string;
  data: Buffer;
  contentType: AllowedImageMimeType;
  metadata?: Record<string, string>;
}

export interface UploadedBlobObject {
  container: BlobContainerKind;
  objectKey: string;
  url: string;
  contentType: AllowedImageMimeType;
  sizeBytes: number;
}

export interface StoredBlobContent {
  data: Buffer;
  contentType: string;
  sizeBytes: number;
}

export interface ManagedBlobReference {
  container: BlobContainerKind;
  objectKey: string;
}

export interface BlobStoragePort {
  upload(input: UploadBlobObjectInput, signal?: AbortSignal): Promise<UploadedBlobObject>;
  delete(container: BlobContainerKind, objectKey: string, signal?: AbortSignal): Promise<boolean>;
  exists(container: BlobContainerKind, objectKey: string, signal?: AbortSignal): Promise<boolean>;
  download(container: BlobContainerKind, objectKey: string, signal?: AbortSignal): Promise<StoredBlobContent | null>;
  resolveManagedObject(url: string | null | undefined): ManagedBlobReference | null;
}

/**
 * Parses a URL tail matching `<containerPath>/<uuid>.<ext>` while ensuring the
 * object key contains no path traversal or extra path segments.
 */
export function extractManagedObjectFromUrlTail(
  rawUrl: string | null | undefined,
  containerSegmentMap: ReadonlyMap<string, BlobContainerKind>,
  expectedOrigin?: string,
): ManagedBlobReference | null {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }

  if (expectedOrigin && parsed.origin !== expectedOrigin) {
    return null;
  }

  const segments = parsed.pathname.split('/').filter((segment) => segment.length > 0);
  if (segments.length < 2) {
    return null;
  }

  const objectKey = segments[segments.length - 1];
  const containerSegment = segments[segments.length - 2];
  const container = containerSegmentMap.get(containerSegment);

  if (!container || !isValidManagedObjectKey(objectKey)) {
    return null;
  }

  return { container, objectKey };
}

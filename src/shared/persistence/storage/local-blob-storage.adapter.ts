import { randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import {
  assertValidManagedObjectKey,
  extractManagedObjectFromUrlTail,
  type AllowedImageMimeType,
  type BlobContainerKind,
  type BlobStoragePort,
  type ManagedBlobReference,
  type StoredBlobContent,
  type UploadBlobObjectInput,
  type UploadedBlobObject,
} from '../../application/blob-storage';

export interface LocalBlobStorageOptions {
  baseDir: string;
  publicBaseUrl?: string;
}

const DEFAULT_LOCAL_PUBLIC_BASE_URL = 'https://storage.ecimycampus.local';

const EXTENSION_TO_MIME: Record<string, AllowedImageMimeType> = {
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

const CONTAINER_MAP: ReadonlyMap<string, BlobContainerKind> = new Map<string, BlobContainerKind>([
  ['posters', 'posters'],
  ['avatars', 'avatars'],
]);

function isNodeErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

/**
 * Filesystem-backed BlobStoragePort adapter for local development and tests.
 *
 * Security & object access strategy:
 * - Objects are persisted under private permissions (`0o700` dirs, `0o600` files) inside
 *   `LOCAL_STORAGE_DIR` and are NEVER mounted or served directly by Fastify (`@fastify/static`
 *   is intentionally absent), preventing arbitrary directory listing or direct local disk exposure.
 * - Returned URLs (`${publicBaseUrl}/${container}/${objectKey}`) act strictly as opaque managed
 *   references; when `STORAGE_PUBLIC_BASE_URL` is set, public/authenticated media delivery is
 *   delegated exclusively to the BFF/gateway/CDN in front of private storage, while production Azure
 *   deployments use private containers (`blobPublicAccess: undefined`).
 */
export class LocalBlobStorageAdapter implements BlobStoragePort {
  private readonly baseDir: string;
  private readonly publicBaseUrl: string;
  private readonly publicOrigin: string;

  constructor(options: LocalBlobStorageOptions) {
    this.baseDir = path.resolve(options.baseDir);
    this.publicBaseUrl = (options.publicBaseUrl || DEFAULT_LOCAL_PUBLIC_BASE_URL).replace(/\/+$/, '');
    this.publicOrigin = new URL(this.publicBaseUrl).origin;
  }

  private resolveObjectPath(container: BlobContainerKind, objectKey: string): { containerDir: string; filePath: string } {
    if (container !== 'posters' && container !== 'avatars') {
      throw new Error(`Unsupported blob container: ${String(container)}`);
    }
    assertValidManagedObjectKey(objectKey);

    const containerDir = path.resolve(this.baseDir, container);
    const filePath = path.resolve(containerDir, objectKey);
    const relative = path.relative(containerDir, filePath);

    if (relative.startsWith('..') || path.isAbsolute(relative) || relative.includes(path.sep)) {
      throw new Error(`Path traversal rejected for object key: ${objectKey}`);
    }

    return { containerDir, filePath };
  }

  private async assertNotSymlink(targetPath: string): Promise<void> {
    try {
      const stat = await fs.lstat(targetPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Symbolic link target rejected in local blob storage: ${path.basename(targetPath)}`);
      }
    } catch (error) {
      if (!isNodeErrno(error, 'ENOENT')) {
        throw error;
      }
    }
  }

  async upload(input: UploadBlobObjectInput, signal?: AbortSignal): Promise<UploadedBlobObject> {
    if (signal?.aborted) {
      throw new Error('Local blob upload aborted');
    }

    const { containerDir, filePath } = this.resolveObjectPath(input.container, input.objectKey);
    await fs.mkdir(containerDir, { recursive: true, mode: 0o700 });
    await this.assertNotSymlink(containerDir);
    await this.assertNotSymlink(filePath);

    const tempPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tempPath, input.data, { mode: 0o600, signal });
      await fs.rename(tempPath, filePath);
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }

    return {
      container: input.container,
      objectKey: input.objectKey,
      url: `${this.publicBaseUrl}/${input.container}/${input.objectKey}`,
      contentType: input.contentType,
      sizeBytes: input.data.byteLength,
    };
  }

  async delete(container: BlobContainerKind, objectKey: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      throw new Error('Local blob delete aborted');
    }

    const { filePath } = this.resolveObjectPath(container, objectKey);
    try {
      await fs.unlink(filePath);
      return true;
    } catch (error) {
      if (isNodeErrno(error, 'ENOENT')) {
        return false;
      }
      throw error;
    }
  }

  async exists(container: BlobContainerKind, objectKey: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      throw new Error('Local blob exists check aborted');
    }

    const { filePath } = this.resolveObjectPath(container, objectKey);
    try {
      await fs.access(filePath, fsConstants.F_OK);
      return true;
    } catch (error) {
      if (isNodeErrno(error, 'ENOENT')) {
        return false;
      }
      throw error;
    }
  }

  async download(
    container: BlobContainerKind,
    objectKey: string,
    signal?: AbortSignal,
  ): Promise<StoredBlobContent | null> {
    if (signal?.aborted) {
      throw new Error('Local blob download aborted');
    }

    const { filePath } = this.resolveObjectPath(container, objectKey);
    try {
      const data = await fs.readFile(filePath, { signal });
      const ext = path.extname(objectKey).toLowerCase();
      return {
        data,
        contentType: EXTENSION_TO_MIME[ext] ?? 'application/octet-stream',
        sizeBytes: data.byteLength,
      };
    } catch (error) {
      if (isNodeErrno(error, 'ENOENT')) {
        return null;
      }
      throw error;
    }
  }

  resolveManagedObject(url: string | null | undefined): ManagedBlobReference | null {
    return extractManagedObjectFromUrlTail(url, CONTAINER_MAP, this.publicOrigin);
  }
}

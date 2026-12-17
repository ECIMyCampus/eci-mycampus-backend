import { BlobServiceClient, type ContainerClient, RestError } from '@azure/storage-blob';
import {
  assertValidManagedObjectKey,
  extractManagedObjectFromUrlTail,
  type BlobContainerKind,
  type BlobStoragePort,
  type ManagedBlobReference,
  type StoredBlobContent,
  type UploadBlobObjectInput,
  type UploadedBlobObject,
} from '../../application/blob-storage';
import { BadGatewayException } from '../../errors/app.exception';
import type { AppLogger } from '../../utils/logger';

export interface AzureBlobStorageOptions {
  connectionString?: string;
  accountUrl?: string;
  postersContainer?: string;
  avatarsContainer?: string;
  publicBaseUrl?: string;
  timeoutMs?: number;
  logger?: Pick<AppLogger, 'warn' | 'error'>;
}

const DEFAULT_TIMEOUT_MS = 10_000;

function createTimeoutController(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Azure Blob operation timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new Error('Operation aborted'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function getSafeAzureErrorInfo(error: unknown): { statusCode?: number; errorCode?: string } {
  if (error instanceof RestError) {
    return { statusCode: error.statusCode, errorCode: error.code };
  }
  if (typeof error === 'object' && error !== null) {
    const statusCode = 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : undefined;
    const errorCode = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
    return { statusCode, errorCode };
  }
  return {};
}

function sanitizeAzureContainerName(name: string | undefined, fallback: string): string {
  const resolved = (name ?? fallback).trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/.test(resolved)) {
    throw new Error(`Invalid Azure Blob container name: ${resolved}`);
  }
  return resolved;
}

/**
 * Azure Blob Storage / Azurite adapter implementing BlobStoragePort.
 * Containers are provisioned privately (`createIfNotExists()` without public access)
 * and errors/logs never expose connection strings, SAS query strings or account keys.
 */
export class AzureBlobStorageAdapter implements BlobStoragePort {
  private readonly serviceClient: BlobServiceClient;
  private readonly containerNames: Record<BlobContainerKind, string>;
  private readonly containerSegmentMap: Map<string, BlobContainerKind>;
  private readonly publicBaseUrl?: string;
  private readonly expectedOrigin?: string;
  private readonly timeoutMs: number;
  private readonly logger?: Pick<AppLogger, 'warn' | 'error'>;
  private readonly containerInitPromises = new Map<string, Promise<ContainerClient>>();

  constructor(options: AzureBlobStorageOptions) {
    const connectionString = options.connectionString?.trim();
    const accountUrl = options.accountUrl?.trim();

    if (connectionString) {
      this.serviceClient = BlobServiceClient.fromConnectionString(connectionString);
    } else if (accountUrl) {
      this.serviceClient = new BlobServiceClient(accountUrl);
    } else {
      throw new Error('AzureBlobStorageAdapter requires connectionString or accountUrl.');
    }

    const postersName = sanitizeAzureContainerName(options.postersContainer, 'posters');
    const avatarsName = sanitizeAzureContainerName(options.avatarsContainer, 'avatars');
    this.containerNames = {
      posters: postersName,
      avatars: avatarsName,
    };

    this.containerSegmentMap = new Map<string, BlobContainerKind>([
      [postersName, 'posters'],
      [avatarsName, 'avatars'],
    ]);

    this.publicBaseUrl = options.publicBaseUrl ? options.publicBaseUrl.replace(/\/+$/, '') : undefined;
    if (this.publicBaseUrl) {
      this.expectedOrigin = new URL(this.publicBaseUrl).origin;
    } else {
      this.expectedOrigin = new URL(this.serviceClient.url).origin;
    }

    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.logger = options.logger;
  }

  private getActualContainerName(container: BlobContainerKind): string {
    if (container !== 'posters' && container !== 'avatars') {
      throw new Error(`Unsupported blob container kind: ${String(container)}`);
    }
    return this.containerNames[container];
  }

  private async ensurePrivateContainer(
    containerName: string,
    abortSignal: AbortSignal,
  ): Promise<ContainerClient> {
    const existing = this.containerInitPromises.get(containerName);
    if (existing) {
      return existing;
    }

    const initPromise = (async () => {
      const containerClient = this.serviceClient.getContainerClient(containerName);
      // Do NOT pass `access: 'blob' | 'container'`: containers stay private by default.
      await containerClient.createIfNotExists({ abortSignal });
      return containerClient;
    })();

    this.containerInitPromises.set(containerName, initPromise);
    try {
      return await initPromise;
    } catch (error) {
      this.containerInitPromises.delete(containerName);
      throw error;
    }
  }

  private buildSafeUrl(containerName: string, objectKey: string, blockBlobUrl: string): string {
    if (this.publicBaseUrl) {
      return `${this.publicBaseUrl}/${containerName}/${objectKey}`;
    }
    const parsed = new URL(blockBlobUrl);
    // Never retain any query string / SAS parameters in returned public metadata URLs.
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  }

  private translateAndLogFailure(
    operation: 'upload' | 'delete' | 'exists' | 'download',
    containerName: string,
    objectKey: string,
    error: unknown,
  ): never {
    const safeInfo = getSafeAzureErrorInfo(error);
    this.logger?.error(
      {
        operation,
        container: containerName,
        objectKey,
        statusCode: safeInfo.statusCode,
        errorCode: safeInfo.errorCode,
      },
      'Azure Blob Storage operation failed',
    );
    throw new BadGatewayException('No fue posible completar la operación con el almacenamiento de archivos.');
  }

  async upload(input: UploadBlobObjectInput, externalSignal?: AbortSignal): Promise<UploadedBlobObject> {
    assertValidManagedObjectKey(input.objectKey);
    const containerName = this.getActualContainerName(input.container);
    const { signal, dispose } = createTimeoutController(this.timeoutMs, externalSignal);

    try {
      const containerClient = await this.ensurePrivateContainer(containerName, signal);
      const blockBlobClient = containerClient.getBlockBlobClient(input.objectKey);

      await blockBlobClient.uploadData(input.data, {
        blobHTTPHeaders: {
          blobContentType: input.contentType,
          blobCacheControl: 'private, max-age=31536000, immutable',
        },
        metadata: input.metadata,
        abortSignal: signal,
      });

      return {
        container: input.container,
        objectKey: input.objectKey,
        url: this.buildSafeUrl(containerName, input.objectKey, blockBlobClient.url),
        contentType: input.contentType,
        sizeBytes: input.data.byteLength,
      };
    } catch (error) {
      this.translateAndLogFailure('upload', containerName, input.objectKey, error);
    } finally {
      dispose();
    }
  }

  async delete(container: BlobContainerKind, objectKey: string, externalSignal?: AbortSignal): Promise<boolean> {
    assertValidManagedObjectKey(objectKey);
    const containerName = this.getActualContainerName(container);
    const { signal, dispose } = createTimeoutController(this.timeoutMs, externalSignal);

    try {
      const containerClient = this.serviceClient.getContainerClient(containerName);
      const blockBlobClient = containerClient.getBlockBlobClient(objectKey);
      const response = await blockBlobClient.deleteIfExists({
        deleteSnapshots: 'include',
        abortSignal: signal,
      });
      return response.succeeded;
    } catch (error) {
      const safeInfo = getSafeAzureErrorInfo(error);
      if (safeInfo.statusCode === 404 || safeInfo.errorCode === 'ContainerNotFound') {
        return false;
      }
      this.translateAndLogFailure('delete', containerName, objectKey, error);
    } finally {
      dispose();
    }
  }

  async exists(container: BlobContainerKind, objectKey: string, externalSignal?: AbortSignal): Promise<boolean> {
    assertValidManagedObjectKey(objectKey);
    const containerName = this.getActualContainerName(container);
    const { signal, dispose } = createTimeoutController(this.timeoutMs, externalSignal);

    try {
      const containerClient = this.serviceClient.getContainerClient(containerName);
      const blockBlobClient = containerClient.getBlockBlobClient(objectKey);
      return await blockBlobClient.exists({ abortSignal: signal });
    } catch (error) {
      const safeInfo = getSafeAzureErrorInfo(error);
      if (safeInfo.statusCode === 404 || safeInfo.errorCode === 'ContainerNotFound') {
        return false;
      }
      this.translateAndLogFailure('exists', containerName, objectKey, error);
    } finally {
      dispose();
    }
  }

  async download(
    container: BlobContainerKind,
    objectKey: string,
    externalSignal?: AbortSignal,
  ): Promise<StoredBlobContent | null> {
    assertValidManagedObjectKey(objectKey);
    const containerName = this.getActualContainerName(container);
    const { signal, dispose } = createTimeoutController(this.timeoutMs, externalSignal);

    try {
      const containerClient = this.serviceClient.getContainerClient(containerName);
      const blockBlobClient = containerClient.getBlockBlobClient(objectKey);
      const properties = await blockBlobClient.getProperties({ abortSignal: signal });
      const data = await blockBlobClient.downloadToBuffer(0, undefined, { abortSignal: signal });
      return {
        data,
        contentType: properties.contentType ?? 'application/octet-stream',
        sizeBytes: data.byteLength,
      };
    } catch (error) {
      const safeInfo = getSafeAzureErrorInfo(error);
      if (
        safeInfo.statusCode === 404 ||
        safeInfo.errorCode === 'BlobNotFound' ||
        safeInfo.errorCode === 'ContainerNotFound'
      ) {
        return null;
      }
      this.translateAndLogFailure('download', containerName, objectKey, error);
    } finally {
      dispose();
    }
  }

  resolveManagedObject(url: string | null | undefined): ManagedBlobReference | null {
    return extractManagedObjectFromUrlTail(url, this.containerSegmentMap, this.expectedOrigin);
  }
}

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BlobServiceClient } from '@azure/storage-blob';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getCriticalConfigIssues, loadConfig } from '../../src/config/env';
import {
  extractManagedObjectFromUrlTail,
  generateSafeImageObjectKey,
  isValidManagedObjectKey,
  type BlobContainerKind,
} from '../../src/shared/application/blob-storage';
import { BadGatewayException } from '../../src/shared/errors/app.exception';
import { AzureBlobStorageAdapter } from '../../src/shared/persistence/storage/azure-blob-storage.adapter';
import { LocalBlobStorageAdapter } from '../../src/shared/persistence/storage/local-blob-storage.adapter';
import { isContainerHarnessRequired, isDockerAvailable } from '../helpers/pgbouncer-harness';
import { startAzuriteHarness, type AzuriteHarness } from '../helpers/azurite-harness';

describe('BlobStoragePort (Local FS, path security, Azure config, and Azurite)', () => {
  describe('Safe naming rules and managed key resolution', () => {
    it('generates random UUID keys and blocks path traversal', () => {
      const jpgKey = generateSafeImageObjectKey('image/jpeg');
      const pngKey = generateSafeImageObjectKey('image/png');
      const webpKey = generateSafeImageObjectKey('image/webp');

      expect(isValidManagedObjectKey(jpgKey)).toBe(true);
      expect(jpgKey.endsWith('.jpg')).toBe(true);
      expect(isValidManagedObjectKey(pngKey)).toBe(true);
      expect(pngKey.endsWith('.png')).toBe(true);
      expect(isValidManagedObjectKey(webpKey)).toBe(true);
      expect(webpKey.endsWith('.webp')).toBe(true);
      expect(jpgKey).not.toBe(generateSafeImageObjectKey('image/jpeg'));

      expect(isValidManagedObjectKey('../secret.jpg')).toBe(false);
      expect(isValidManagedObjectKey('sub/secret.jpg')).toBe(false);
      expect(isValidManagedObjectKey('avatar-usuario.jpg')).toBe(false);
      expect(isValidManagedObjectKey(`${randomUUID()}.svg`)).toBe(false);
    });

    it('resolves only URLs from managed origin and rejects external links', () => {
      const containers = new Map<string, BlobContainerKind>([
        ['posters', 'posters'],
        ['avatars', 'avatars'],
      ]);
      const validKey = `${randomUUID()}.webp`;

      expect(
        extractManagedObjectFromUrlTail(
          `https://storage.ecimycampus.local/avatars/${validKey}`,
          containers,
          'https://storage.ecimycampus.local',
        ),
      ).toEqual({ container: 'avatars', objectKey: validKey });

      expect(
        extractManagedObjectFromUrlTail(
          `https://graph.microsoft.com/avatars/${validKey}`,
          containers,
          'https://storage.ecimycampus.local',
        ),
      ).toBeNull();

      expect(
        extractManagedObjectFromUrlTail(
          'https://storage.ecimycampus.local/avatars/../../etc/passwd',
          containers,
          'https://storage.ecimycampus.local',
        ),
      ).toBeNull();
    });
  });

  describe('LocalBlobStorageAdapter', () => {
    it('uploads, checks, downloads, and deletes objects preserving directory isolation', async () => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eci-local-blob-'));
      try {
        const adapter = new LocalBlobStorageAdapter({ baseDir: tempDir });
        const key = generateSafeImageObjectKey('image/png');
        const payload = Buffer.from('local-png-binary-content');

        const uploaded = await adapter.upload({
          container: 'posters',
          objectKey: key,
          data: payload,
          contentType: 'image/png',
        });

        expect(uploaded.url).toBe(`https://storage.ecimycampus.local/posters/${key}`);
        expect(adapter.resolveManagedObject(uploaded.url)).toEqual({ container: 'posters', objectKey: key });
        expect(await adapter.exists('posters', key)).toBe(true);

        const downloaded = await adapter.download('posters', key);
        expect(downloaded).not.toBeNull();
        expect(downloaded!.contentType).toBe('image/png');
        expect(downloaded!.data.equals(payload)).toBe(true);

        expect(await adapter.delete('posters', key)).toBe(true);
        expect(await adapter.delete('posters', key)).toBe(false);
        expect(await adapter.exists('posters', key)).toBe(false);
        expect(await adapter.download('posters', key)).toBeNull();

        await expect(
          adapter.upload({
            container: 'avatars',
            objectKey: '../escape.png',
            data: payload,
            contentType: 'image/png',
          }),
        ).rejects.toThrow(/Unsafe or invalid managed blob object key/);
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('supports custom publicBaseUrl, jpg/webp MIME detection, unsupported container errors, and aborted signals', async () => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eci-local-blob-ext-'));
      try {
        const adapter = new LocalBlobStorageAdapter({
          baseDir: tempDir,
          publicBaseUrl: 'https://cdn.campus.test/',
        });

        const jpgKey = generateSafeImageObjectKey('image/jpeg');
        const webpKey = generateSafeImageObjectKey('image/webp');
        const payload = Buffer.from('local-media-bytes');

        const uploadedJpg = await adapter.upload({
          container: 'avatars',
          objectKey: jpgKey,
          data: payload,
          contentType: 'image/jpeg',
        });
        expect(uploadedJpg.url).toBe(`https://cdn.campus.test/avatars/${jpgKey}`);
        expect(adapter.resolveManagedObject(uploadedJpg.url)).toEqual({ container: 'avatars', objectKey: jpgKey });
        expect(adapter.resolveManagedObject(`https://storage.ecimycampus.local/avatars/${jpgKey}`)).toBeNull();
        expect((await adapter.download('avatars', jpgKey))?.contentType).toBe('image/jpeg');

        await adapter.upload({
          container: 'posters',
          objectKey: webpKey,
          data: payload,
          contentType: 'image/webp',
        });
        expect((await adapter.download('posters', webpKey))?.contentType).toBe('image/webp');

        await expect(
          adapter.upload({
            container: 'invalid' as BlobContainerKind,
            objectKey: jpgKey,
            data: payload,
            contentType: 'image/jpeg',
          }),
        ).rejects.toThrow(/Unsupported blob container/);

        const aborted = new AbortController();
        aborted.abort();
        await expect(
          adapter.upload(
            { container: 'avatars', objectKey: jpgKey, data: payload, contentType: 'image/jpeg' },
            aborted.signal,
          ),
        ).rejects.toThrow(/upload aborted/);
        await expect(adapter.delete('avatars', jpgKey, aborted.signal)).rejects.toThrow(/delete aborted/);
        await expect(adapter.exists('avatars', jpgKey, aborted.signal)).rejects.toThrow(/exists check aborted/);
        await expect(adapter.download('avatars', jpgKey, aborted.signal)).rejects.toThrow(/download aborted/);

        // Clean up temporary symlink check where OS permits creating symlinks
        const symlinkKey = generateSafeImageObjectKey('image/png');
        const targetFile = path.join(tempDir, 'outside.png');
        await fs.writeFile(targetFile, payload);
        const containerDir = path.join(tempDir, 'avatars');
        await fs.mkdir(containerDir, { recursive: true });
        let symlinkCreated = false;
        try {
          await fs.symlink(targetFile, path.join(containerDir, symlinkKey));
          symlinkCreated = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EPERM') {
            throw err;
          }
        }
        if (symlinkCreated) {
          await expect(
            adapter.upload({
              container: 'avatars',
              objectKey: symlinkKey,
              data: payload,
              contentType: 'image/png',
            }),
          ).rejects.toThrow(/Symbolic link target rejected/);
        }
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('AzureBlobStorageAdapter: safe errors and config validation', () => {
    it('never exposes connection strings or credentials in logs or exceptions on Azure failure', async () => {
      const syntheticAccountKey = Buffer.from('SuperSecretKey123456789012345678901234567890').toString('base64');
      const fakeConnStr =
        `DefaultEndpointsProtocol=https;AccountName=ecisecretacct;AccountKey=${syntheticAccountKey};EndpointSuffix=core.windows.net`;
      const logger = { warn: vi.fn(), error: vi.fn() };
      const adapter = new AzureBlobStorageAdapter({
        connectionString: fakeConnStr,
        timeoutMs: 1_500,
        logger,
      });

      const key = generateSafeImageObjectKey('image/jpeg');
      // Point to an unreachable endpoint forcing a controllable connection error / timeout
      const unreachableAdapter = new AzureBlobStorageAdapter({
        accountUrl: 'http://127.0.0.1:1/devstoreaccount1',
        timeoutMs: 1_000,
        logger,
      });

      await expect(
        unreachableAdapter.upload({
          container: 'avatars',
          objectKey: key,
          data: Buffer.from('jpeg-payload'),
          contentType: 'image/jpeg',
        }),
      ).rejects.toBeInstanceOf(BadGatewayException);

      expect(logger.error).toHaveBeenCalledTimes(1);
      const serializedLogs = JSON.stringify(logger.error.mock.calls);
      expect(serializedLogs).not.toContain('ecisecretacct');
      expect(serializedLogs).not.toContain('AccountKey');
      expect(adapter.resolveManagedObject(`https://ecisecretacct.blob.core.windows.net/avatars/${key}?sv=sas-secret`)).toEqual({
        container: 'avatars',
        objectKey: key,
      });

      // Constructor and container validation guards
      expect(() => new AzureBlobStorageAdapter({})).toThrow(/requires connectionString or accountUrl/);
      expect(
        () =>
          new AzureBlobStorageAdapter({
            accountUrl: 'http://127.0.0.1:1/devstoreaccount1',
            postersContainer: 'INVALID_UPPERCASE',
          }),
      ).toThrow(/Invalid Azure Blob container name/);
      await expect(
        unreachableAdapter.exists('unsupported' as BlobContainerKind, key),
      ).rejects.toThrow(/Unsupported blob container kind/);

      // Unreachable endpoint translates delete, exists, and download failures safely to BadGatewayException
      await expect(unreachableAdapter.exists('avatars', key)).rejects.toBeInstanceOf(BadGatewayException);
      await expect(unreachableAdapter.delete('avatars', key)).rejects.toBeInstanceOf(BadGatewayException);
      await expect(unreachableAdapter.download('avatars', key)).rejects.toBeInstanceOf(BadGatewayException);
    });

    it('validates Azure configuration fail-fast in env.ts when STORAGE_PROVIDER=azure', () => {
      const baseProdEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://user:pass@pgbouncer.internal:6432/ecimycampus?pgbouncer=true',
        JWT_SECRET: 'super_secure_production_jwt_secret_1234',
        QR_HMAC_SECRET: 'super_secure_production_qr_secret_1234',
        EXPECTED_AZURE_FDID: '00000000-0000-0000-0000-000000000000',
        ORIGIN_VERIFY_SECRET: 'origin_verify_secret_with_enough_length',
        MICROSOFT_CLIENT_ID: 'ms-client-id',
        MICROSOFT_CLIENT_SECRET: 'ms-client-secret',
        MICROSOFT_ALLOWED_TENANTS: 'tenant-1',
        MICROSOFT_REDIRECT_URI: 'https://campus.example.edu.co/api/v1/auth/microsoft/callback',
      };

      // Local default works for smoke test without Azure credentials
      const localProdConfig = loadConfig(baseProdEnv);
      expect(localProdConfig.storage?.provider).toBe('local');
      expect(getCriticalConfigIssues(localProdConfig)).toEqual([]);

      // Missing Azure credentials when STORAGE_PROVIDER=azure fails fast
      expect(() =>
        loadConfig({
          ...baseProdEnv,
          STORAGE_PROVIDER: 'azure',
        }),
      ).toThrow(/STORAGE_PROVIDER/);

      // Non-HTTPS URL rejected in production
      expect(() =>
        loadConfig({
          ...baseProdEnv,
          STORAGE_PROVIDER: 'azure',
          AZURE_STORAGE_ACCOUNT_URL: 'http://ecimycampus.blob.core.windows.net',
        }),
      ).toThrow(/AZURE_STORAGE_ACCOUNT_URL/);

      const azureProdConfig = loadConfig({
        ...baseProdEnv,
        STORAGE_PROVIDER: 'azure',
        AZURE_STORAGE_ACCOUNT_URL: 'https://ecimycampus.blob.core.windows.net',
      });
      expect(azureProdConfig.storage?.provider).toBe('azure');
      expect(getCriticalConfigIssues(azureProdConfig)).toEqual([]);
    });
  });

  const shouldRunAzurite = isContainerHarnessRequired() || isDockerAvailable();

  describe.runIf(shouldRunAzurite)('Real integration with Azurite (Testcontainers)', () => {
    let azurite: AzuriteHarness;

    beforeAll(async () => {
      azurite = await startAzuriteHarness();
    }, 90_000);

    afterAll(async () => {
      await azurite?.stop();
    });

    it('creates private containers, uploads, downloads, and deletes objects without allowing anonymous public read', async () => {
      const logger = { warn: vi.fn(), error: vi.fn() };
      const adapter = new AzureBlobStorageAdapter({
        connectionString: azurite.connectionString,
        postersContainer: 'posters',
        avatarsContainer: 'avatars',
        timeoutMs: 10_000,
        logger,
      });

      const posterKey = generateSafeImageObjectKey('image/webp');
      const posterBytes = Buffer.from('RIFF\x12\x00\x00\x00WEBPfake-integration-bytes');
      const uploaded = await adapter.upload({
        container: 'posters',
        objectKey: posterKey,
        data: posterBytes,
        contentType: 'image/webp',
      });

      expect(uploaded.container).toBe('posters');
      expect(uploaded.objectKey).toBe(posterKey);
      expect(uploaded.url).toBe(`${azurite.blobEndpoint}/posters/${posterKey}`);
      expect(adapter.resolveManagedObject(uploaded.url)).toEqual({
        container: 'posters',
        objectKey: posterKey,
      });
      expect(await adapter.exists('posters', posterKey)).toBe(true);

      // Verify container was created private by default (no direct public access)
      const serviceClient = BlobServiceClient.fromConnectionString(azurite.connectionString);
      const props = await serviceClient.getContainerClient('posters').getProperties();
      expect(props.blobPublicAccess).toBeUndefined();

      const anonymousResponse = await fetch(uploaded.url);
      expect(anonymousResponse.ok).toBe(false);
      expect([401, 403, 404, 409]).toContain(anonymousResponse.status);

      const downloaded = await adapter.download('posters', posterKey);
      expect(downloaded).not.toBeNull();
      expect(downloaded!.contentType).toBe('image/webp');
      expect(downloaded!.data.equals(posterBytes)).toBe(true);

      expect(await adapter.delete('posters', posterKey)).toBe(true);
      expect(await adapter.delete('posters', posterKey)).toBe(false);
      expect(await adapter.exists('posters', posterKey)).toBe(false);
      expect(await adapter.download('posters', posterKey)).toBeNull();

      // Also validate full private `avatars` container lifecycle in Azurite (createIfNotExists, upload, exists, download, delete)
      const avatarKey = generateSafeImageObjectKey('image/png');
      const avatarBytes = Buffer.from('\x89PNG\r\n\x1a\nfake-azurite-avatar');
      const uploadedAvatar = await adapter.upload({
        container: 'avatars',
        objectKey: avatarKey,
        data: avatarBytes,
        contentType: 'image/png',
      });
      expect(uploadedAvatar.container).toBe('avatars');
      const avatarProps = await serviceClient.getContainerClient('avatars').getProperties();
      expect(avatarProps.blobPublicAccess).toBeUndefined();
      expect(await adapter.exists('avatars', avatarKey)).toBe(true);
      expect((await adapter.download('avatars', avatarKey))?.data.equals(avatarBytes)).toBe(true);
      expect(await adapter.delete('avatars', avatarKey)).toBe(true);
      expect(await adapter.exists('avatars', avatarKey)).toBe(false);
    }, 30_000);

    it('returns false/null for missing containers and translates aborted signals safely to BadGatewayException', async () => {
      const logger = { warn: vi.fn(), error: vi.fn() };
      const adapter = new AzureBlobStorageAdapter({
        connectionString: azurite.connectionString,
        postersContainer: 'missing-posters-pr53',
        avatarsContainer: 'missing-avatars-pr53',
        timeoutMs: 5_000,
        logger,
      });
      const key = generateSafeImageObjectKey('image/png');

      expect(await adapter.exists('posters', key)).toBe(false);
      expect(await adapter.delete('posters', key)).toBe(false);
      expect(await adapter.download('posters', key)).toBeNull();

      const aborted = new AbortController();
      aborted.abort();
      await expect(
        adapter.upload(
          { container: 'posters', objectKey: key, data: Buffer.from('x'), contentType: 'image/png' },
          aborted.signal,
        ),
      ).rejects.toBeInstanceOf(BadGatewayException);
    }, 30_000);
  });
});

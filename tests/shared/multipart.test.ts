import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import type { AppConfig } from '../../src/config/env';
import { eventsHttpModule } from '../../src/modules/events/module';
import { EventConflictServiceImpl } from '../../src/modules/events/services/impl/event-conflict.service.impl';
import { EventsServiceImpl } from '../../src/modules/events/services/impl/events.service.impl';
import { ImageUploadServiceImpl } from '../../src/modules/events/services/impl/image-upload.service.impl';
import { EventValidatorImpl } from '../../src/modules/events/validators/impl/event.validator.impl';
import { NotificationsServiceImpl } from '../../src/modules/notifications/services/impl/notifications.service.impl';
import { UserProfile } from '../../src/modules/auth';
import { usersHttpModule } from '../../src/modules/users/module';
import { UsersServiceImpl } from '../../src/modules/users/services/impl/users.service.impl';
import { SharpImageProcessor } from '../../src/shared/persistence/storage/sharp-image-processor';
import {
  createUnifiedRegistrationsServiceForEventsTests,
  InMemoryEventRepository,
  InMemoryRegistrationRepository,
  InMemoryReportRepository,
  NOW,
  RecordingPublisher,
} from '../events/support/fixtures';
import {
  buildMultipartImagePayload,
  createRealImageBuffer,
  InMemoryBlobStorageAdapter,
} from '../helpers/image-fixtures';
import { InMemoryNotificationRepository } from '../notifications/support/fixtures';
import { buildTestUser, InMemoryUserProfileRepository, MockPasswordHasher } from '../users/support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

async function createLargePngOver1MiB(width: number, height: number): Promise<Buffer> {
  const raw = randomBytes(width * height * 3);
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer();
}

describe('Multipart edge cases, effective limits (2 MB / 5 MB), and no public local storage exposure', () => {
  let app: FastifyInstance;
  let blobStorage: InMemoryBlobStorageAdapter;
  let usersRepo: InMemoryUserProfileRepository;

  const tokenFor = (userId = 'mp-user-1') =>
    `Bearer ${app.jwt.sign({
      id: userId,
      email: `${userId}@mail.escuelaing.edu.co`,
      fullName: 'Usuario Multipart',
      role: 'ESTUDIANTE',
      permissions: [],
    })}`;

  beforeEach(async () => {
    blobStorage = new InMemoryBlobStorageAdapter();
    usersRepo = new InMemoryUserProfileRepository();
    const user = buildTestUser({
      id: 'mp-user-1',
      profile: new UserProfile({
        userId: 'mp-user-1',
        fullName: 'Usuario Multipart',
        facultyId: 'fac-sistemas',
        academicProgram: 'Ingeniería de Sistemas',
        interests: [],
        avatarUrl: null,
        useMicrosoftPhoto: true,
        habeasDataAcceptedAt: new Date(),
      }),
    });
    usersRepo.users.set(user.id!, user);

    const imageProcessor = new SharpImageProcessor();
    const usersService = new UsersServiceImpl(
      usersRepo,
      new MockPasswordHasher(),
      { info() {}, warn() {}, error() {} },
      { imageProcessor, blobStorage },
    );

    const eventsRepo = new InMemoryEventRepository();
    const registrationsRepo = new InMemoryRegistrationRepository();
    eventsRepo.registrationRepository = registrationsRepo;
    const reportsRepo = new InMemoryReportRepository();
    const notificationsService = new NotificationsServiceImpl(new InMemoryNotificationRepository());
    const eventsService = new EventsServiceImpl(
      eventsRepo,
      registrationsRepo,
      reportsRepo,
      new EventValidatorImpl(reportsRepo),
      new RecordingPublisher(),
      new EventConflictServiceImpl(eventsRepo),
      new ImageUploadServiceImpl({ imageProcessor, blobStorage }),
      () => NOW,
      notificationsService,
      eventsRepo,
      createUnifiedRegistrationsServiceForEventsTests(eventsRepo, registrationsRepo, notificationsService, () => NOW),
    );

    app = await buildApp(config, () => ({
      modules: [usersHttpModule({ usersService }), eventsHttpModule(eventsService)],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('rejects with 400 multiple files, unexpected fields, and truncated multipart streams without affecting subsequent requests', async () => {
    const validPng = await createRealImageBuffer('png', { width: 32, height: 32 });
    const boundary = '----ecimycampus-edge-test';

    // 1. Multiple files -> 400 (neither 413 nor 500)
    const twoFilesPayload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      validPng,
      Buffer.from(
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="b.png"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      validPng,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const multiFileRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/users/me/photo',
      headers: {
        authorization: tokenFor(),
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: twoFilesPayload,
    });
    expect(multiFileRes.statusCode).toBe(400);

    // 2. Unexpected text field -> 400
    const unexpectedField = buildMultipartImagePayload({
      fileBuffer: validPng,
      mimeType: 'image/png',
      filename: 'ok.png',
      fields: { isAdmin: 'true' },
    });
    const unexpectedFieldRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/users/me/photo',
      headers: {
        authorization: tokenFor(),
        'content-type': unexpectedField.contentType,
      },
      payload: unexpectedField.payload,
    });
    expect(unexpectedFieldRes.statusCode).toBe(400);

    // 3. Unexpected file field -> 400
    const unexpectedFileField = buildMultipartImagePayload({
      fileBuffer: validPng,
      mimeType: 'image/png',
      filename: 'ok.png',
      fieldName: 'executablePayload',
    });
    const unexpectedFileRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/poster-validations',
      headers: {
        authorization: tokenFor(),
        'content-type': unexpectedFileField.contentType,
      },
      payload: unexpectedFileField.payload,
    });
    expect(unexpectedFileRes.statusCode).toBe(400);

    // 4. Truncated multipart stream missing closing boundary -> 400 (not 500)
    const truncatedPayload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cut.png"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      validPng.subarray(0, Math.floor(validPng.byteLength / 2)),
    ]);
    const truncatedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/poster-validations',
      headers: {
        authorization: tokenFor(),
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: truncatedPayload,
    });
    expect(truncatedRes.statusCode).toBe(400);

    // 5. Next healthy request must succeed without hung streams
    const healthyMp = buildMultipartImagePayload({
      fileBuffer: validPng,
      mimeType: 'image/png',
      filename: 'healthy.png',
    });
    const healthyRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/users/me/photo',
      headers: {
        authorization: tokenFor(),
        'content-type': healthyMp.contentType,
      },
      payload: healthyMp.payload,
    });
    expect(healthyRes.statusCode).toBe(200);
  });

  it('enforces 2 MB for profile and 5 MB for posters without being blocked by Fastify global bodyLimit (1 MiB)', async () => {
    // Valid image ~1.49 MiB (> 1 MiB Fastify global default, <= 2 MiB profile limit)
    const photo15MiB = await createLargePngOver1MiB(800, 650);
    expect(photo15MiB.byteLength).toBeGreaterThan(1024 * 1024);
    expect(photo15MiB.byteLength).toBeLessThan(2 * 1024 * 1024);

    const mpPhoto15 = buildMultipartImagePayload({
      fileBuffer: photo15MiB,
      mimeType: 'image/png',
      filename: 'photo-1.5mb.png',
    });
    const photoOk = await app.inject({
      method: 'PUT',
      url: '/api/v1/users/me/photo',
      headers: { authorization: tokenFor(), 'content-type': mpPhoto15.contentType },
      payload: mpPhoto15.payload,
    });
    expect(photoOk.statusCode).toBe(200);

    // Valid image ~2.47 MiB (> 2 MiB profile limit, < 5 MiB poster limit)
    const image25MiB = await createLargePngOver1MiB(900, 960);
    expect(image25MiB.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    expect(image25MiB.byteLength).toBeLessThan(5 * 1024 * 1024);

    const mp25 = buildMultipartImagePayload({
      fileBuffer: image25MiB,
      mimeType: 'image/png',
      filename: 'image-2.5mb.png',
    });

    const profileRejected = await app.inject({
      method: 'PUT',
      url: '/api/v1/users/me/photo',
      headers: { authorization: tokenFor(), 'content-type': mp25.contentType },
      payload: mp25.payload,
    });
    expect(profileRejected.statusCode).toBe(413);
    expect(profileRejected.json().code).toBe('PAYLOAD_TOO_LARGE');

    const posterAccepted = await app.inject({
      method: 'POST',
      url: '/api/v1/events/poster-validations',
      headers: { authorization: tokenFor(), 'content-type': mp25.contentType },
      payload: mp25.payload,
    });
    expect(posterAccepted.statusCode).toBe(200);
    expect(posterAccepted.json().valid).toBe(true);
  }, 30_000);

  it('does not expose static HTTP routes to the local storage directory (404)', async () => {
    for (const candidate of [
      '/storage/avatars/test.png',
      '/avatars/test.png',
      '/posters/test.jpg',
      '/api/v1/media/posters/test.jpg',
    ]) {
      const res = await app.inject({ method: 'GET', url: candidate });
      expect(res.statusCode).toBe(404);
    }
  });
});

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import { authHttpModule } from '../../../src/modules/auth/module';
import { AuthMapper } from '../../../src/modules/auth/mappers/auth.mapper';
import { User } from '../../../src/modules/auth/models/domain/user';
import { AuthServiceImpl } from '../../../src/modules/auth/services/impl/auth.service.impl';
import { AuthValidatorImpl } from '../../../src/modules/auth/validators/impl/auth.validator.impl';
import type { AppConfig } from '../../../src/config/env';
import {
  buildUser,
  InMemoryRefreshTokenRepository,
  InMemoryUserRepository,
  MockPasswordHasher,
  silentLogger,
} from '../support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

const validRegisterBody = {
  email: 'carlos.gomez@mail.escuelaing.edu.co',
  password: 'Password123',
  fullName: 'Carlos Gómez',
  academicProgram: 'Ingeniería Civil',
  interests: ['Estructuras'],
  habeasDataAccepted: true,
};

describe('Auth API (Endpoints, Guards, and Error Handling)', () => {
  let app: FastifyInstance;
  let repository: InMemoryUserRepository;
  let refreshRepo: InMemoryRefreshTokenRepository;
  let hasher: MockPasswordHasher;
  let service: AuthServiceImpl;

  beforeEach(async () => {
    repository = new InMemoryUserRepository();
    refreshRepo = new InMemoryRefreshTokenRepository();
    hasher = new MockPasswordHasher();
    const validator = new AuthValidatorImpl(repository);
    service = new AuthServiceImpl(repository, validator, hasher, silentLogger, refreshRepo);
    const mapper = new AuthMapper();

    app = await buildApp(config, () => ({
      modules: [authHttpModule({ authService: service, authMapper: mapper })],
      dispose: async () => { },
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  it('GET /health responds 200 with status ok', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', service: 'eci-mycampus-backend' });
  });

  describe('POST /api/v1/auth/register', () => {
    it('registers a valid user and returns 201', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: validRegisterBody,
      });

      expect(res.statusCode).toBe(201);
      expect(res.json().message).toContain('registrado exitosamente');
      expect(res.json().user).toMatchObject({
        email: validRegisterBody.email,
        fullName: validRegisterBody.fullName,
        affiliation: 'ESTUDIANTE',
        permissions: [],
        role: 'ESTUDIANTE',
        isAuthorizedOrganizer: false,
      });
    });

    it('returns 400 when email is outside institutional domain (RF-AUT-01)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { ...validRegisterBody, email: 'externo@gmail.com' },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().status).toBe(400);
      expect(res.json().detalles[0].mensaje).toContain('correo institucional válido');
    });

    it('returns 400 when password does not satisfy security policy (RF-AUT-02)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { ...validRegisterBody, password: 'debil' },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().status).toBe(400);
    });

    it('returns 409 when email already exists', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: validRegisterBody,
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: validRegisterBody,
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('Conflict');
    });
  });

  describe('POST /api/v1/auth/login & tokens (RF-AUT-03, RNF-SEG-05)', () => {
    it('authenticates valid credentials and returns access token and HttpOnly cookie', async () => {
      const user = buildUser({ passwordHash: 'hashed_Password123' });
      repository.users.set(user.id!, user);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: {
          email: user.email,
          password: 'Password123',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().token).toBeDefined();
      expect(res.json().refreshToken).toBeDefined();
      expect(res.headers['set-cookie']).toBeDefined();
      expect(res.json().user).toMatchObject({
        fullName: user.fullName,
        affiliation: 'ESTUDIANTE',
        permissions: [],
        role: 'ESTUDIANTE',
        isAuthorizedOrganizer: false,
      });
    });

    it('returns 401 when credentials are invalid', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: {
          email: 'no.existe@mail.escuelaing.edu.co',
          password: 'Password123',
        },
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('Unauthorized');
    });
  });

  describe('POST /api/v1/auth/logout & /refresh (RF-AUT-04, RF-AUT-06)', () => {
    it('logs out and clears HttpOnly cookies', async () => {
      const user = buildUser({ passwordHash: 'hashed_Password123' });
      repository.users.set(user.id!, user);

      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: user.email, password: 'Password123' },
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        payload: { refreshToken: loginRes.json().refreshToken },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().message).toContain('cerrada exitosamente');
    });

    it('renews access token via /refresh endpoint', async () => {
      const user = buildUser({ passwordHash: 'hashed_Password123' });
      repository.users.set(user.id!, user);

      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: user.email, password: 'Password123' },
      });

      const refreshRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken: loginRes.json().refreshToken },
      });

      expect(refreshRes.statusCode).toBe(200);
      expect(refreshRes.json().token).toBeDefined();
      expect(refreshRes.json().refreshToken).toBeDefined();
    });
  });

  describe('Password reset & email verification endpoints (RF-AUT-05, RF-AUT-06, RF-AUT-09)', () => {
    it('completes full forgot and reset password flow', async () => {
      const user = buildUser({ passwordHash: 'hashed_Password123' });
      repository.users.set(user.id!, user);

      const forgotRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        payload: { email: user.email },
      });
      expect(forgotRes.statusCode).toBe(200);

      const userWithToken = await repository.findById(user.id!);
      const resetToken = userWithToken!.passwordResetToken!;

      const resetRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        payload: { token: resetToken, newPassword: 'NewPassword123' },
      });
      expect(resetRes.statusCode).toBe(200);
    });

    it('completes institutional email verification flow', async () => {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { ...validRegisterBody, email: 'verif.test@mail.escuelaing.edu.co' },
      });
      expect(regRes.statusCode).toBe(201);

      const createdUser = await repository.findByEmail('verif.test@mail.escuelaing.edu.co');
      const verifyToken = createdUser!.emailVerificationToken!;

      const verifRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        payload: { token: verifyToken },
      });
      expect(verifRes.statusCode).toBe(200);
      expect(verifRes.json().message).toContain('verificado exitosamente');
    });
  });

  describe('GET /api/v1/auth/me', () => {
    it('returns 200 with authenticated user profile via Bearer token', async () => {
      const user = buildUser();
      repository.users.set(user.id!, user);
      const token = app.jwt.sign({ id: user.id, email: user.email, role: user.role });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        academicProgram: user.profile?.academicProgram,
        semester: null,
        useMicrosoftPhoto: true,
        emailReminders: true,
      });
    });

    it('returns 401 when no token is provided', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me' });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('H-02 policies: mandatory email verification and local registration flag', () => {
    it('rejects login with 403 until email is verified when requireEmailVerification is enabled', async () => {
      const strictService = new AuthServiceImpl(
        repository,
        new AuthValidatorImpl(repository),
        hasher,
        silentLogger,
        refreshRepo,
        { requireEmailVerification: true, allowLocalRegistration: true },
      );
      const strictApp = await buildApp(config, () => ({
        modules: [authHttpModule({ authService: strictService, authMapper: new AuthMapper() })],
        dispose: async () => { },
      }));

      try {
        const regRes = await strictApp.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { ...validRegisterBody, email: 'pendiente@mail.escuelaing.edu.co' },
        });
        expect(regRes.statusCode).toBe(201);

        const blockedLogin = await strictApp.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'pendiente@mail.escuelaing.edu.co', password: validRegisterBody.password },
        });
        expect(blockedLogin.statusCode).toBe(403);

        const stored = await repository.findByEmail('pendiente@mail.escuelaing.edu.co');
        const verifyRes = await strictApp.inject({
          method: 'POST',
          url: '/api/v1/auth/verify-email',
          payload: { token: stored!.emailVerificationToken! },
        });
        expect(verifyRes.statusCode).toBe(200);

        const okLogin = await strictApp.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'pendiente@mail.escuelaing.edu.co', password: validRegisterBody.password },
        });
        expect(okLogin.statusCode).toBe(200);
      } finally {
        await strictApp.close();
      }
    });

    it('rejects POST /register with 403 when allowLocalRegistration is false', async () => {
      const entraOnlyService = new AuthServiceImpl(
        repository,
        new AuthValidatorImpl(repository),
        hasher,
        silentLogger,
        refreshRepo,
        { allowLocalRegistration: false },
      );
      const entraOnlyApp = await buildApp(config, () => ({
        modules: [authHttpModule({ authService: entraOnlyService, authMapper: new AuthMapper() })],
        dispose: async () => { },
      }));

      try {
        const res = await entraOnlyApp.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: validRegisterBody,
        });
        expect(res.statusCode).toBe(403);
      } finally {
        await entraOnlyApp.close();
      }
    });

    it('rejects all local routes with 403 LOCAL_AUTH_DISABLED when local auth is disabled', async () => {
      const user = buildUser({ passwordHash: 'hashed_Password123' });
      repository.users.set(user.id!, user);
      const entraOnlyService = new AuthServiceImpl(
        repository,
        new AuthValidatorImpl(repository),
        hasher,
        silentLogger,
        refreshRepo,
        { allowLocalLogin: false, allowLocalRegistration: false },
      );
      const entraOnlyApp = await buildApp(config, () => ({
        modules: [authHttpModule({ authService: entraOnlyService, authMapper: new AuthMapper() })],
        dispose: async () => { },
      }));

      try {
        const disabledCalls = [
          entraOnlyApp.inject({ method: 'POST', url: '/api/v1/auth/register', payload: validRegisterBody }),
          entraOnlyApp.inject({
            method: 'POST',
            url: '/api/v1/auth/login',
            payload: { email: user.email, password: 'Password123' },
          }),
          entraOnlyApp.inject({
            method: 'POST',
            url: '/api/v1/auth/forgot-password',
            payload: { email: user.email },
          }),
          entraOnlyApp.inject({
            method: 'POST',
            url: '/api/v1/auth/reset-password',
            payload: { token: 'reset-token-test', newPassword: 'NewPassword123' },
          }),
          entraOnlyApp.inject({
            method: 'POST',
            url: '/api/v1/auth/verify-email',
            payload: { token: 'verify-token-test' },
          }),
          entraOnlyApp.inject({
            method: 'POST',
            url: '/api/v1/auth/resend-verification',
            payload: { email: user.email },
          }),
        ];

        for (const res of await Promise.all(disabledCalls)) {
          expect(res.statusCode, res.raw.req.url).toBe(403);
          expect(res.json()).toMatchObject({
            status: 403,
            error: 'Forbidden',
            code: 'LOCAL_AUTH_DISABLED',
            mensaje: 'Acceso habilitado únicamente con cuenta institucional de Microsoft.',
          });
        }
      } finally {
        await entraOnlyApp.close();
      }
    });

    it('caps refreshToken cookie to <= 86400 s and rejects /refresh after 24 hours even with prior renewals', async () => {
      let currentTime = new Date('2026-12-07T10:00:00.000Z');
      const user = buildUser({ passwordHash: 'hashed_Password123' });
      repository.users.set(user.id!, user);
      const boundedService = new AuthServiceImpl(
        repository,
        new AuthValidatorImpl(repository),
        hasher,
        silentLogger,
        refreshRepo,
        { now: () => currentTime },
      );
      const boundedApp = await buildApp(config, () => ({
        modules: [authHttpModule({ authService: boundedService, authMapper: new AuthMapper() })],
        dispose: async () => { },
      }));

      try {
        const loginRes = await boundedApp.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: user.email, password: 'Password123' },
        });
        expect(loginRes.statusCode).toBe(200);
        const loginCookie = String(loginRes.headers['set-cookie']);
        expect(loginCookie).toContain('Max-Age=86400');

        // At +8h and +16h, intermediate rotations never move absoluteExpiresAt past t0 + 24h
        currentTime = new Date(currentTime.getTime() + 8 * 60 * 60 * 1000);
        const firstRefresh = await boundedApp.inject({
          method: 'POST',
          url: '/api/v1/auth/refresh',
          payload: { refreshToken: loginRes.json().refreshToken },
        });
        expect(firstRefresh.statusCode).toBe(200);
        expect(String(firstRefresh.headers['set-cookie'])).toContain('Max-Age=57600');

        currentTime = new Date(currentTime.getTime() + 8 * 60 * 60 * 1000);
        const secondRefresh = await boundedApp.inject({
          method: 'POST',
          url: '/api/v1/auth/refresh',
          payload: { refreshToken: firstRefresh.json().refreshToken },
        });
        expect(secondRefresh.statusCode).toBe(200);
        expect(String(secondRefresh.headers['set-cookie'])).toContain('Max-Age=28800');

        // At 23h 45m, refresh succeeds and cookie Max-Age shrinks to exact 900s (15 min), never 86400 or 7 days
        currentTime = new Date(currentTime.getTime() + (7 * 60 + 45) * 60 * 1000);
        const refreshRes = await boundedApp.inject({
          method: 'POST',
          url: '/api/v1/auth/refresh',
          payload: { refreshToken: secondRefresh.json().refreshToken },
        });
        expect(refreshRes.statusCode).toBe(200);
        const rotatedCookie = String(refreshRes.headers['set-cookie']);
        expect(rotatedCookie).toContain('Max-Age=900');

        // At 24h exact (15 minutes later), now === absoluteExpiresAt rejects refresh with 401
        currentTime = new Date(currentTime.getTime() + 15 * 60 * 1000);
        const expiredRes = await boundedApp.inject({
          method: 'POST',
          url: '/api/v1/auth/refresh',
          payload: { refreshToken: refreshRes.json().refreshToken },
        });
        expect(expiredRes.statusCode).toBe(401);
      } finally {
        await boundedApp.close();
      }
    });

    it('rejects POST /login with 403 when allowLocalLogin is false', async () => {
      const user = buildUser({ passwordHash: 'hashed_Password123' });
      repository.users.set(user.id!, user);
      const entraOnlyService = new AuthServiceImpl(
        repository,
        new AuthValidatorImpl(repository),
        hasher,
        silentLogger,
        refreshRepo,
        { allowLocalLogin: false },
      );
      const entraOnlyApp = await buildApp(config, () => ({
        modules: [authHttpModule({ authService: entraOnlyService, authMapper: new AuthMapper() })],
        dispose: async () => { },
      }));

      try {
        const res = await entraOnlyApp.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: user.email, password: 'Password123' },
        });
        expect(res.statusCode).toBe(403);
      } finally {
        await entraOnlyApp.close();
      }
    });

    it('rejects local login of a passwordless Microsoft account with 401 and hides its existence on forgot-password', async () => {
      const msUser = buildUser({
        id: 'ms-route-user',
        email: 'ms.route@mail.escuelaing.edu.co',
        passwordHash: null,
        microsoftOid: 'oid-route-1',
        microsoftTenantId: 'tenant-1',
      });
      repository.users.set(msUser.id!, msUser);

      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: msUser.email, password: 'AnyPassword123' },
      });
      expect(loginRes.statusCode).toBe(401);

      const forgotRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        payload: { email: msUser.email },
      });
      expect(forgotRes.statusCode).toBe(200);
      const stored = await repository.findById(msUser.id!);
      expect(stored?.passwordResetToken).toBeNull();
    });

    it('records dataConsentVersion and dataConsentAt synchronized with habeasDataAcceptedAt on local registration', async () => {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { ...validRegisterBody, email: 'consent.test@mail.escuelaing.edu.co', semester: 7 },
      });
      expect(regRes.statusCode).toBe(201);

      const stored = await repository.findByEmail('consent.test@mail.escuelaing.edu.co');
      expect(stored?.profile?.semester).toBe(7);
      expect(stored?.profile?.dataConsentVersion).toBe('2026-1');
      expect(stored?.profile?.dataConsentAt).toEqual(stored?.profile?.habeasDataAcceptedAt);
    });
  });

  describe('CI-08, live capabilities, and additive contract (PR-1.4)', () => {
    it('rejects spoofed domains with 400 and derives PERSONAL only after verify-email', async () => {
      const spoofed = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { ...validRegisterBody, email: 'bad@mail.escuelaing.edu.co.evil.com' },
      });
      expect(spoofed.statusCode).toBe(400);

      const regRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { ...validRegisterBody, email: 'docente.route@escuelaing.edu.co' },
      });
      expect(regRes.statusCode).toBe(201);
      expect(regRes.json().user).toMatchObject({
        affiliation: 'ESTUDIANTE',
        permissions: [],
        role: 'ESTUDIANTE',
      });

      const created = await repository.findByEmail('docente.route@escuelaing.edu.co');
      const verifyRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        payload: { token: created!.emailVerificationToken! },
      });
      expect(verifyRes.statusCode).toBe(200);

      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'docente.route@escuelaing.edu.co', password: validRegisterBody.password },
      });
      expect(loginRes.statusCode).toBe(200);
      expect(loginRes.json().user).toMatchObject({
        affiliation: 'PERSONAL',
        permissions: [],
        role: 'DOCENTE',
        isAuthorizedOrganizer: false,
      });
    });

    it('reflects new capabilities on /refresh and immediately invalidates previous tokens upon revoking APROBADOR/ADMINISTRADOR (CI-08)', async () => {
      const ci08App = await buildApp(config, () => ({
        modules: [authHttpModule({ authService: service, authMapper: new AuthMapper() })],
        verifyActorSession: (userId) => repository.findSessionStateById(userId),
        dispose: async () => {},
      }));

      try {
        const approver = buildUser({
          id: 'u-ci08-route',
          email: 'aprobador.route@escuelaing.edu.co',
          passwordHash: 'hashed_Password123',
          affiliation: 'PERSONAL',
          capabilities: ['APROBADOR'],
          tokenVersion: 0,
          isEmailVerified: true,
        });
        repository.users.set(approver.id!, approver);

        const loginRes = await ci08App.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: approver.email, password: 'Password123' },
        });
        expect(loginRes.statusCode).toBe(200);
        const accessToken = loginRes.json().token as string;
        const firstRefresh = loginRes.json().refreshToken as string;
        expect(loginRes.json().user).toMatchObject({
          affiliation: 'PERSONAL',
          permissions: ['APROBADOR'],
          role: 'MODERADOR',
          isAuthorizedOrganizer: true,
        });

        const meBefore = await ci08App.inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { authorization: `Bearer ${accessToken}` },
        });
        expect(meBefore.statusCode).toBe(200);
        expect(meBefore.json()).toMatchObject({
          affiliation: 'PERSONAL',
          permissions: ['APROBADOR'],
          role: 'MODERADOR',
          isAuthorizedOrganizer: true,
        });

        // PUBLICADOR granted without incrementing tokenVersion: /refresh emits live capabilities.
        repository.users.set(
          approver.id!,
          new User({
            ...approver,
            affiliation: 'PERSONAL',
            capabilities: ['APROBADOR', 'PUBLICADOR'],
            tokenVersion: 0,
          }),
        );
        const refreshRes = await ci08App.inject({
          method: 'POST',
          url: '/api/v1/auth/refresh',
          payload: { refreshToken: firstRefresh },
        });
        expect(refreshRes.statusCode).toBe(200);
        expect(refreshRes.json()).toMatchObject({
          affiliation: 'PERSONAL',
          permissions: ['PUBLICADOR', 'APROBADOR'],
          role: 'MODERADOR',
          isAuthorizedOrganizer: true,
        });
        const meAfterRefresh = await ci08App.inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { authorization: `Bearer ${refreshRes.json().token}` },
        });
        expect(meAfterRefresh.statusCode).toBe(200);
        expect(meAfterRefresh.json()).toMatchObject({
          affiliation: 'PERSONAL',
          permissions: ['PUBLICADOR', 'APROBADOR'],
          role: 'MODERADOR',
          isAuthorizedOrganizer: true,
        });

        // APROBADOR revoked while incrementing tokenVersion -> previous JWT fails immediately with 401.
        repository.users.set(
          approver.id!,
          new User({
            ...approver,
            affiliation: 'PERSONAL',
            capabilities: [],
            tokenVersion: 1,
          }),
        );
        const meAfterRevoke = await ci08App.inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { authorization: `Bearer ${accessToken}` },
        });
        expect(meAfterRevoke.statusCode).toBe(401);
      } finally {
        await ci08App.close();
      }
    });
  });
});

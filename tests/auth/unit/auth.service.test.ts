import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  LocalAuthDisabledException,
  UnauthorizedException,
} from '../../../src/shared/errors/app.exception';
import { SESSION_ABSOLUTE_MAX_MS } from '../../../src/modules/auth/models/domain/session-policy';
import type { INotificationsService } from '../../../src/modules/notifications';
import {
  buildNotificationIdempotencyKey,
  sha256Short,
  type ITransactionalOutboxWriter,
  type TransactionalNotificationDraft,
} from '../../../src/shared/application/outbox';
import type { IUnitOfWork } from '../../../src/shared/application/unit-of-work';
import { createPrismaUnitOfWork } from '../../../src/shared/persistence/prisma-transaction';
import { User, UserProfile } from '../../../src/modules/auth/models/domain/user';
import { AuthServiceImpl } from '../../../src/modules/auth/services/impl/auth.service.impl';
import { AuthValidatorImpl } from '../../../src/modules/auth/validators/impl/auth.validator.impl';
import {
  buildUser,
  InMemoryRefreshTokenRepository,
  InMemoryUserRepository,
  MockPasswordHasher,
} from '../support/fixtures';

describe('AuthServiceImpl', () => {
  let repository: InMemoryUserRepository;
  let refreshRepo: InMemoryRefreshTokenRepository;
  let validator: AuthValidatorImpl;
  let hasher: MockPasswordHasher;
  let service: AuthServiceImpl;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const registrationFor = (email: string) => ({
    email,
    password: 'Secret123',
    profile: new UserProfile({
      fullName: 'Ana Pérez',
      facultyId: null,
      academicProgram: null,
      interests: [],
      avatarUrl: null,
      isAuthorizedOrganizer: false,
      habeasDataAcceptedAt: new Date(),
    }),
  });

  beforeEach(() => {
    repository = new InMemoryUserRepository();
    refreshRepo = new InMemoryRefreshTokenRepository();
    validator = new AuthValidatorImpl(repository);
    hasher = new MockPasswordHasher();
    service = new AuthServiceImpl(repository, validator, hasher, logger, refreshRepo);
  });

  describe('register', () => {
    it('registers a new student with @mail email and generates activation token (RN-003)', async () => {
      // Arrange
      const registration = registrationFor('ana.perez@mail.escuelaing.edu.co');

      // Act
      const { user: created, verificationToken } = await service.register(registration);

      // Assert
      expect(created.id).toBeDefined();
      expect(created.email).toBe(registration.email);
      expect(created.role).toBe('ESTUDIANTE');
      expect(created.passwordHash).toBe('hashed_Secret123');
      expect(verificationToken).toBeDefined();
      expect(repository.auditLogs).toHaveLength(1);
      expect(repository.auditLogs[0].action).toBe('USER_REGISTERED');
    });

    it('registers an @escuelaing email keeping base ESTUDIANTE affiliation until email is verified (PR-1.4)', async () => {
      // Arrange
      const registration = registrationFor('carlos.profesor@escuelaing.edu.co');

      // Act
      const { user: created } = await service.register(registration);

      // Assert
      expect(created.isEmailVerified).toBe(false);
      expect(created.affiliation).toBe('ESTUDIANTE');
      expect(created.role).toBe('ESTUDIANTE');
    });

    it('rejects registration when email already exists (409 Conflict)', async () => {
      // Arrange
      const existing = buildUser();
      repository.users.set(existing.id!, existing);

      // Act + Assert
      const hash = vi.spyOn(hasher, 'hash');
      await expect(service.register(registrationFor(existing.email))).rejects.toThrow(ConflictException);
      expect(hash).not.toHaveBeenCalled();
    });

    it('audit failure does not interrupt registration and is logged', async () => {
      // Arrange
      vi.spyOn(repository, 'logAudit').mockRejectedValueOnce(new Error('sin conexión'));

      // Act
      const { user: created } = await service.register(registrationFor('b@mail.escuelaing.edu.co'));

      // Assert
      expect(created.id).toBeDefined();
      expect(logger.error).toHaveBeenCalledOnce();
    });
  });

  describe('login & security policies (RN-010, RNF-SEG-04)', () => {
    it('authenticates valid credentials, issues refresh token, and records audit', async () => {
      // Arrange
      const user = buildUser();
      repository.users.set(user.id!, user);

      // Act
      const result = await service.login({
        email: user.email,
        password: 'Secret123',
        ipAddress: '127.0.0.1',
      });

      // Assert
      expect(result.user.id).toBe(user.id);
      expect(result.refreshToken).toBeDefined();
      expect(refreshRepo.tokens.size).toBe(1);
      expect(repository.auditLogs).toHaveLength(1);
      expect(repository.auditLogs[0].action).toBe('USER_LOGIN');
    });

    it('fails with 401 when user does not exist', async () => {
      // Act + Assert
      await expect(
        service.login({ email: 'inexistente@mail.escuelaing.edu.co', password: 'Secret123' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('locks the account for 15 minutes after 5 consecutive failed attempts (RN-010, RNF-SEG-04)', async () => {
      // Arrange
      const user = buildUser();
      repository.users.set(user.id!, user);

      // 4 failed attempts
      for (let i = 0; i < 4; i++) {
        await expect(service.login({ email: user.email, password: 'WrongPassword' })).rejects.toThrow(
          UnauthorizedException,
        );
      }

      const userAfter4 = await repository.findById(user.id!);
      expect(userAfter4?.failedLoginAttempts).toBe(4);
      expect(userAfter4?.isLocked()).toBe(false);

      // 5th failed attempt: must lock account
      await expect(service.login({ email: user.email, password: 'WrongPassword' })).rejects.toThrow(
        /bloqueada temporalmente por 5 intentos/i,
      );

      const userAfter5 = await repository.findById(user.id!);
      expect(userAfter5?.failedLoginAttempts).toBe(5);
      expect(userAfter5?.isLocked()).toBe(true);

      // Subsequent attempts while locked are immediately rejected
      await expect(service.login({ email: user.email, password: 'Secret123' })).rejects.toThrow(
        /bloqueada temporalmente/i,
      );
    });
  });

  describe('refresh token & session rotation (RF-AUT-04, RF-AUT-06)', () => {
    it('renews access token by rotating refresh token', async () => {
      // Arrange
      const user = buildUser();
      repository.users.set(user.id!, user);
      const loginRes = await service.login({ email: user.email, password: 'Secret123' });

      // Act
      const refreshRes = await service.refreshToken(loginRes.refreshToken);

      // Assert
      expect(refreshRes.user.id).toBe(user.id);
      expect(refreshRes.newRefreshToken).toBeDefined();
      expect(refreshRes.newRefreshToken).not.toBe(loginRes.refreshToken);

      // Attempting to reuse previous token must fail
      await expect(service.refreshToken(loginRes.refreshToken)).rejects.toThrow(UnauthorizedException);
    });

    it('logs out by revoking refresh token in repository (RF-AUT-04)', async () => {
      // Arrange
      const user = buildUser();
      repository.users.set(user.id!, user);
      const loginRes = await service.login({ email: user.email, password: 'Secret123' });

      // Act
      await service.logout(loginRes.refreshToken, user.id);

      // Assert
      await expect(service.refreshToken(loginRes.refreshToken)).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('password recovery & email verification (RF-AUT-05, RF-AUT-06, RF-AUT-09)', () => {
    it('generates reset token and allows changing password', async () => {
      // Arrange
      const user = buildUser();
      repository.users.set(user.id!, user);

      // Act
      const { resetToken } = await service.forgotPassword(user.email);
      expect(resetToken).toBeDefined();

      await service.resetPassword(resetToken!, 'NewSecret123');

      // Assert: login with old password fails, login with new password succeeds
      await expect(service.login({ email: user.email, password: 'Secret123' })).rejects.toThrow(
        UnauthorizedException,
      );
      const newLogin = await service.login({ email: user.email, password: 'NewSecret123' });
      expect(newLogin.user.id).toBe(user.id);
    });

    it('verifies institutional email successfully with valid token (RF-AUT-05)', async () => {
      // Arrange
      const { user, verificationToken } = await service.register(
        registrationFor('estudiante.nuevo@mail.escuelaing.edu.co'),
      );
      expect(user.isEmailVerified).toBe(false);

      // Act
      await service.verifyEmail(verificationToken);

      // Assert
      const verified = await repository.findById(user.id!);
      expect(verified?.isEmailVerified).toBe(true);
    });

    it('resends verification link when account is not yet verified (RF-AUT-09)', async () => {
      // Arrange
      const { user } = await service.register(registrationFor('sin.verificar@mail.escuelaing.edu.co'));

      // Act
      const { verificationToken } = await service.resendVerification(user.email);
      expect(verificationToken).toBeDefined();

      // If already verified, resend is rejected
      await service.verifyEmail(verificationToken);
      await expect(service.resendVerification(user.email)).rejects.toThrow(BusinessRuleException);
    });

    it('blocks login when requireEmailVerification is enabled and allows sign-in after verification', async () => {
      const notificationsMock: INotificationsService = {
        getUserNotifications: vi.fn(),
        markAsRead: vi.fn(),
        markAllAsRead: vi.fn(),
        enqueueNotification: vi.fn().mockResolvedValue(undefined),
      };
      const strictService = new AuthServiceImpl(
        repository,
        validator,
        hasher,
        logger,
        refreshRepo,
        { requireEmailVerification: true, allowLocalRegistration: true },
        notificationsMock,
      );

      const { verificationToken } = await strictService.register(registrationFor('estricto@mail.escuelaing.edu.co'));
      expect(notificationsMock.enqueueNotification).toHaveBeenCalledTimes(1);

      await expect(
        strictService.login({ email: 'estricto@mail.escuelaing.edu.co', password: 'Secret123' }),
      ).rejects.toThrow(ForbiddenException);

      await strictService.resendVerification('estricto@mail.escuelaing.edu.co');
      expect(notificationsMock.enqueueNotification).toHaveBeenCalledTimes(2);

      const updated = await repository.findByEmail('estricto@mail.escuelaing.edu.co');
      await strictService.verifyEmail(updated?.emailVerificationToken ?? verificationToken);

      const loginResult = await strictService.login({
        email: 'estricto@mail.escuelaing.edu.co',
        password: 'Secret123',
      });
      expect(loginResult.user.isEmailVerified).toBe(true);
    });

    it('prevents registering local accounts when allowLocalRegistration is false', async () => {
      const entraOnlyService = new AuthServiceImpl(repository, validator, hasher, logger, refreshRepo, {
        allowLocalRegistration: false,
      });

      await expect(entraOnlyService.register(registrationFor('nuevo@mail.escuelaing.edu.co'))).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('PR-3.3: register atomically rolls back user and audit if outbox fails and never exposes verificationToken in logs', async () => {
      const enqueuedDrafts: TransactionalNotificationDraft[] = [];
      const uow: IUnitOfWork = createPrismaUnitOfWork({
        $transaction: async (fn) => {
          const snapshotUsers = new Map(repository.users);
          const snapshotLogs = [...repository.auditLogs];
          try {
            return await fn({});
          } catch (error) {
            repository.users.clear();
            for (const [k, v] of snapshotUsers.entries()) repository.users.set(k, v);
            repository.auditLogs.length = 0;
            repository.auditLogs.push(...snapshotLogs);
            throw error;
          }
        },
      });
      const failingOutboxWriter: ITransactionalOutboxWriter = {
        enqueue: vi.fn().mockRejectedValue(new Error('outbox caído')),
        enqueueBatch: vi.fn(),
      };
      logger.error.mockClear();
      const atomicService = new AuthServiceImpl(
        repository,
        validator,
        hasher,
        logger,
        refreshRepo,
        {},
        undefined,
        uow,
        failingOutboxWriter,
      );

      await expect(
        atomicService.register(registrationFor('rollback@mail.escuelaing.edu.co')),
      ).rejects.toThrow('outbox caído');

      expect(await repository.findByEmail('rollback@mail.escuelaing.edu.co')).toBeNull();
      expect(repository.auditLogs).toHaveLength(0);
      expect(enqueuedDrafts).toHaveLength(0);
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain('verify-token');

      const happyWriter: ITransactionalOutboxWriter = {
        enqueue: vi.fn(async (_tx, draft) => {
          enqueuedDrafts.push(draft);
        }),
        enqueueBatch: vi.fn(),
      };
      const transactionalService = new AuthServiceImpl(
        repository,
        validator,
        hasher,
        logger,
        refreshRepo,
        {},
        undefined,
        uow,
        happyWriter,
      );

      const { user } = await transactionalService.register(
        registrationFor('atomico@mail.escuelaing.edu.co'),
      );
      const { verificationToken: resentToken } = await transactionalService.resendVerification(
        'atomico@mail.escuelaing.edu.co',
      );

      expect(enqueuedDrafts).toHaveLength(2);
      expect(enqueuedDrafts[0]).toMatchObject({
        eventType: 'EMAIL_VERIFICATION',
        recipientId: user.id,
        idempotencyKey: buildNotificationIdempotencyKey({
          eventType: 'EMAIL_VERIFICATION',
          scopeId: user.id!,
          recipientId: user.id!,
          discriminant: 'register',
        }),
      });
      expect(enqueuedDrafts[1]).toMatchObject({
        eventType: 'EMAIL_VERIFICATION',
        recipientId: user.id,
        idempotencyKey: buildNotificationIdempotencyKey({
          eventType: 'EMAIL_VERIFICATION',
          scopeId: user.id!,
          recipientId: user.id!,
          discriminant: `resend:${sha256Short(resentToken!)}`,
        }),
      });
      expect(enqueuedDrafts[0]!.idempotencyKey).not.toBe(enqueuedDrafts[1]!.idempotencyKey);

      // Failing resendVerification also rolls back verification token rotation atomically
      const failOnResendService = new AuthServiceImpl(
        repository,
        validator,
        hasher,
        logger,
        refreshRepo,
        {},
        undefined,
        uow,
        failingOutboxWriter,
      );
      await expect(
        failOnResendService.resendVerification('atomico@mail.escuelaing.edu.co'),
      ).rejects.toThrow('outbox caído');
      const reloaded = await repository.findByEmail('atomico@mail.escuelaing.edu.co');
      expect(reloaded?.emailVerificationToken).toBe(resentToken);
    });

    it('PR-3.3: without unitOfWork, verification email enqueue failure propagates error fail-fast without swallowing it', async () => {
      const failingNotifications: INotificationsService = {
        getUserNotifications: vi.fn(),
        markAsRead: vi.fn(),
        markAllAsRead: vi.fn(),
        enqueueNotification: vi.fn().mockRejectedValue(new Error('outbox caído')),
      };
      logger.error.mockClear();
      const failFastService = new AuthServiceImpl(
        repository,
        validator,
        hasher,
        logger,
        refreshRepo,
        {},
        failingNotifications,
      );

      await expect(
        failFastService.register(registrationFor('resiliente@mail.escuelaing.edu.co')),
      ).rejects.toThrow('outbox caído');
    });
  });

  describe('passwordless accounts (Microsoft Entra ID) and allowLocalLogin switch', () => {
    it('rejects local login with 401 without verifying hash when passwordHash is null', async () => {
      const msUser = buildUser({
        id: 'ms-user-1',
        email: 'ms.user@mail.escuelaing.edu.co',
        passwordHash: null,
        microsoftOid: 'oid-123',
        microsoftTenantId: 'tenant-123',
        isEmailVerified: true,
      });
      repository.users.set(msUser.id!, msUser);
      const verifySpy = vi.spyOn(hasher, 'verify');

      await expect(service.login({ email: msUser.email, password: 'Secret123' })).rejects.toThrow(
        UnauthorizedException,
      );
      expect(verifySpy).not.toHaveBeenCalled();
    });

    it('does not generate reset token in forgotPassword for passwordless accounts', async () => {
      const msUser = buildUser({
        id: 'ms-user-2',
        email: 'ms.forgot@mail.escuelaing.edu.co',
        passwordHash: null,
        microsoftOid: 'oid-456',
      });
      repository.users.set(msUser.id!, msUser);

      const res = await service.forgotPassword(msUser.email);
      expect(res.resetToken).toBeNull();
    });

    it('rejects resetPassword when account has no local password', async () => {
      const msUser = buildUser({
        id: 'ms-user-3',
        email: 'ms.reset@mail.escuelaing.edu.co',
        passwordHash: null,
        microsoftOid: 'oid-789',
        passwordResetToken: 'reset-token-forzado',
        passwordResetExpiresAt: new Date(Date.now() + 60_000),
      });
      repository.users.set(msUser.id!, msUser);

      await expect(service.resetPassword('reset-token-forzado', 'NewSecret123')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('prevents local login when allowLocalLogin is false', async () => {
      const user = buildUser();
      repository.users.set(user.id!, user);
      const ssoOnlyService = new AuthServiceImpl(repository, validator, hasher, logger, refreshRepo, {
        allowLocalLogin: false,
        allowLocalRegistration: false,
      });

      await expect(ssoOnlyService.login({ email: user.email, password: 'Secret123' })).rejects.toThrow(
        LocalAuthDisabledException,
      );
      await expect(ssoOnlyService.forgotPassword(user.email)).rejects.toThrow(LocalAuthDisabledException);
      await expect(ssoOnlyService.resetPassword('tok', 'NewSecret123')).rejects.toThrow(LocalAuthDisabledException);
      await expect(ssoOnlyService.verifyEmail('tok')).rejects.toThrow(LocalAuthDisabledException);
      await expect(ssoOnlyService.resendVerification(user.email)).rejects.toThrow(LocalAuthDisabledException);
    });
  });

  describe('24-hour absolute session cap (D-43, BE-SEC-05)', () => {
    it('maintains sessionStartedAt and absoluteExpiresAt (+24h) without extending cap across multiple renewals and expires at exact 24h', async () => {
      let currentTime = new Date('2026-12-07T08:00:00.000Z');
      const user = buildUser();
      repository.users.set(user.id!, user);

      const timedService = new AuthServiceImpl(repository, validator, hasher, logger, refreshRepo, {
        now: () => currentTime,
        refreshWindowMs: 8 * 60 * 60 * 1000,
      });

      const loginRes = await timedService.login({ email: user.email, password: 'Secret123' });
      const initialStartedAt = new Date('2026-12-07T08:00:00.000Z');
      const expectedHardCap = new Date(initialStartedAt.getTime() + SESSION_ABSOLUTE_MAX_MS);

      expect(loginRes.absoluteExpiresAt).toEqual(expectedHardCap);
      expect(loginRes.expiresAt).toEqual(new Date(initialStartedAt.getTime() + 8 * 60 * 60 * 1000));

      let currentToken = loginRes.refreshToken;

      // Refresh at +6h -> sliding window stays below +24h (+14h)
      currentTime = new Date(initialStartedAt.getTime() + 6 * 60 * 60 * 1000);
      const r1 = await timedService.refreshToken(currentToken);
      expect(r1.absoluteExpiresAt).toEqual(expectedHardCap);
      expect(r1.expiresAt).toEqual(new Date(initialStartedAt.getTime() + 14 * 60 * 60 * 1000));
      currentToken = r1.newRefreshToken;

      // Refresh at +13h -> sliding window stays below +24h (+21h)
      currentTime = new Date(initialStartedAt.getTime() + 13 * 60 * 60 * 1000);
      const r2 = await timedService.refreshToken(currentToken);
      expect(r2.absoluteExpiresAt).toEqual(expectedHardCap);
      expect(r2.expiresAt).toEqual(new Date(initialStartedAt.getTime() + 21 * 60 * 60 * 1000));
      currentToken = r2.newRefreshToken;

      // Refresh at +20h -> now + 8h would be +28h, MUST clamp to exact +24h ceiling
      currentTime = new Date(initialStartedAt.getTime() + 20 * 60 * 60 * 1000);
      const r3 = await timedService.refreshToken(currentToken);
      expect(r3.absoluteExpiresAt).toEqual(expectedHardCap);
      expect(r3.expiresAt).toEqual(expectedHardCap);
      currentToken = r3.newRefreshToken;

      // Refresh at +23h 45m -> still succeeds, expiresAt locked to exact 15m left (expectedHardCap)
      currentTime = new Date(initialStartedAt.getTime() + (23 * 60 + 45) * 60 * 1000);
      const r4 = await timedService.refreshToken(currentToken);
      expect(r4.absoluteExpiresAt).toEqual(expectedHardCap);
      expect(r4.expiresAt).toEqual(expectedHardCap);
      currentToken = r4.newRefreshToken;

      const latestStored = [...refreshRepo.tokens.values()].at(-1)!;
      expect(latestStored.sessionStartedAt).toEqual(initialStartedAt);
      expect(latestStored.absoluteExpiresAt).toEqual(expectedHardCap);

      // Exactly at 24h (86,400,000 ms) -> rejected 401
      currentTime = new Date(expectedHardCap.getTime());
      await expect(timedService.refreshToken(currentToken)).rejects.toThrow(UnauthorizedException);

      // Past 24h -> also rejected 401
      currentTime = new Date(expectedHardCap.getTime() + 1);
      await expect(timedService.refreshToken(currentToken)).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('verified-domain affiliation and live capabilities on refresh (PR-1.4)', () => {
    it('keeps base ESTUDIANTE until email verification and derives PERSONAL on verifyEmail only for @escuelaing.edu.co', async () => {
      const { user, verificationToken } = await service.register(registrationFor('docente.nuevo@escuelaing.edu.co'));
      expect(user.isEmailVerified).toBe(false);
      expect(user.affiliation).toBe('ESTUDIANTE');
      expect(user.capabilities).toEqual([]);
      expect(user.role).toBe('ESTUDIANTE');

      await service.verifyEmail(verificationToken);

      const verified = await repository.findById(user.id!);
      expect(verified?.isEmailVerified).toBe(true);
      expect(verified?.affiliation).toBe('PERSONAL');
      expect(verified?.role).toBe('DOCENTE');
      expect(verified?.capabilities).toEqual([]);
    });

    it('rejects spoofed or non-institutional domains on registration', async () => {
      for (const spoofedEmail of [
        'atacante@fake@mail.escuelaing.edu.co',
        'atacante@mail.escuelaing.edu.co.evil.com',
        'atacante@evilmail.escuelaing.edu.co',
        'atacante@sub.escuelaing.edu.co',
      ]) {
        await expect(service.register(registrationFor(spoofedEmail))).rejects.toThrow(BadRequestException);
      }
    });

    it('recalculates capabilities and affiliation from database in refreshToken', async () => {
      const user = buildUser({
        email: 'docente@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: [],
        isEmailVerified: true,
      });
      repository.users.set(user.id!, user);

      const loginRes = await service.login({ email: user.email, password: 'Secret123' });
      expect(loginRes.user.capabilities).toEqual([]);
      expect(loginRes.user.role).toBe('DOCENTE');

      repository.users.set(
        user.id!,
        new User({
          ...user,
          affiliation: 'PERSONAL',
          capabilities: ['PUBLICADOR'],
        }),
      );

      const refreshed = await service.refreshToken(loginRes.refreshToken);
      expect(refreshed.user.affiliation).toBe('PERSONAL');
      expect(refreshed.user.capabilities).toEqual(['PUBLICADOR']);
      expect(refreshed.user.role).toBe('DOCENTE');
      expect(refreshed.user.isAuthorizedOrganizer).toBe(true);
    });

    it('rejects refreshToken and revokes sessions when the account was deactivated', async () => {
      const user = buildUser();
      repository.users.set(user.id!, user);
      const loginRes = await service.login({ email: user.email, password: 'Secret123' });

      repository.users.set(
        user.id!,
        new User({
          ...user,
          isActive: false,
        }),
      );

      await expect(service.refreshToken(loginRes.refreshToken)).rejects.toThrow(UnauthorizedException);
      expect([...refreshRepo.tokens.values()].every((token) => token.isRevoked)).toBe(true);
    });

    it('records REFRESH_TOKEN_REUSE_DETECTED audit log when a revoked refresh token is reused', async () => {
      const user = buildUser();
      repository.users.set(user.id!, user);

      const loginRes = await service.login({ email: user.email, password: 'Secret123' });
      const rotated = await service.refreshToken(loginRes.refreshToken);
      expect(rotated.newRefreshToken).not.toBe(loginRes.refreshToken);

      await expect(service.refreshToken(loginRes.refreshToken)).rejects.toThrow(UnauthorizedException);
      expect([...refreshRepo.tokens.values()].every((token) => token.isRevoked)).toBe(true);
      expect(repository.auditLogs.some((entry) => entry.action === 'REFRESH_TOKEN_REUSE_DETECTED')).toBe(true);
      const reuseEntry = repository.auditLogs.find((entry) => entry.action === 'REFRESH_TOKEN_REUSE_DETECTED');
      expect(reuseEntry?.actorId).toBe(user.id);
    });
  });
});

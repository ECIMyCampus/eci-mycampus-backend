import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from '../../../src/shared/errors/app.exception';
import type { INotificationsService } from '../../../src/modules/notifications';
import { UserProfile } from '../../../src/modules/auth/models/domain/user';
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
    it('registra un estudiante nuevo con correo @mail y genera token de activación (RN-003)', async () => {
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

    it('registra un docente con correo @escuelaing asignando rol DOCENTE (RN-003, RN-015)', async () => {
      // Arrange
      const registration = registrationFor('carlos.profesor@escuelaing.edu.co');

      // Act
      const { user: created } = await service.register(registration);

      // Assert
      expect(created.role).toBe('DOCENTE');
    });

    it('rechaza el registro si el correo ya existe (409 Conflict)', async () => {
      // Arrange
      const existing = buildUser();
      repository.users.set(existing.id!, existing);

      // Act + Assert
      const hash = vi.spyOn(hasher, 'hash');
      await expect(service.register(registrationFor(existing.email))).rejects.toThrow(ConflictException);
      expect(hash).not.toHaveBeenCalled();
    });

    it('un fallo de auditoría no interrumpe el registro y queda en el log', async () => {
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
    it('autentica credenciales válidas, genera refresh token y registra auditoría', async () => {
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

    it('falla con 401 si el usuario no existe', async () => {
      // Act + Assert
      await expect(
        service.login({ email: 'inexistente@mail.escuelaing.edu.co', password: 'Secret123' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('bloquea la cuenta por 15 minutos tras 5 intentos fallidos consecutivos (RN-010, RNF-SEG-04)', async () => {
      // Arrange
      const user = buildUser();
      repository.users.set(user.id!, user);

      // 4 intentos fallidos
      for (let i = 0; i < 4; i++) {
        await expect(service.login({ email: user.email, password: 'WrongPassword' })).rejects.toThrow(
          UnauthorizedException,
        );
      }

      const userAfter4 = await repository.findById(user.id!);
      expect(userAfter4?.failedLoginAttempts).toBe(4);
      expect(userAfter4?.isLocked()).toBe(false);

      // 5to intento fallido: debe bloquearse
      await expect(service.login({ email: user.email, password: 'WrongPassword' })).rejects.toThrow(
        /bloqueada temporalmente por 5 intentos/i,
      );

      const userAfter5 = await repository.findById(user.id!);
      expect(userAfter5?.failedLoginAttempts).toBe(5);
      expect(userAfter5?.isLocked()).toBe(true);

      // Intentos posteriores mientras esté bloqueado son rechazados inmediatamente
      await expect(service.login({ email: user.email, password: 'Secret123' })).rejects.toThrow(
        /bloqueada temporalmente/i,
      );
    });
  });

  describe('refresh token & session rotation (RF-AUT-04, RF-AUT-06)', () => {
    it('renueva el token de acceso rotando el refresh token', async () => {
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

      // Intentar reusar el token anterior debe fallar
      await expect(service.refreshToken(loginRes.refreshToken)).rejects.toThrow(UnauthorizedException);
    });

    it('cierra sesión revocando el refresh token en el repositorio (RF-AUT-04)', async () => {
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
    it('genera token de restablecimiento y permite cambiar la contraseña', async () => {
      // Arrange
      const user = buildUser();
      repository.users.set(user.id!, user);

      // Act
      const { resetToken } = await service.forgotPassword(user.email);
      expect(resetToken).toBeDefined();

      await service.resetPassword(resetToken!, 'NewSecret123');

      // Assert: login con clave anterior falla, login con nueva clave triunfa
      await expect(service.login({ email: user.email, password: 'Secret123' })).rejects.toThrow(
        UnauthorizedException,
      );
      const newLogin = await service.login({ email: user.email, password: 'NewSecret123' });
      expect(newLogin.user.id).toBe(user.id);
    });

    it('verifica el correo institucional exitosamente con token válido (RF-AUT-05)', async () => {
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

    it('reenvía enlace de verificación si la cuenta no ha sido verificada (RF-AUT-09)', async () => {
      // Arrange
      const { user } = await service.register(registrationFor('sin.verificar@mail.escuelaing.edu.co'));

      // Act
      const { verificationToken } = await service.resendVerification(user.email);
      expect(verificationToken).toBeDefined();

      // Si ya está verificada, rechaza el reenvío
      await service.verifyEmail(verificationToken);
      await expect(service.resendVerification(user.email)).rejects.toThrow(BusinessRuleException);
    });

    it('bloquea login si requireEmailVerification está activo y permite entrar tras verificar', async () => {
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

    it('impide registrar cuentas locales si allowLocalRegistration es false', async () => {
      const entraOnlyService = new AuthServiceImpl(repository, validator, hasher, logger, refreshRepo, {
        allowLocalRegistration: false,
      });

      await expect(entraOnlyService.register(registrationFor('nuevo@mail.escuelaing.edu.co'))).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('un fallo al encolar correo de verificación no bloquea el registro ni expone el token en logs', async () => {
      const failingNotifications: INotificationsService = {
        getUserNotifications: vi.fn(),
        markAsRead: vi.fn(),
        markAllAsRead: vi.fn(),
        enqueueNotification: vi.fn().mockRejectedValue(new Error('outbox caído')),
      };
      logger.error.mockClear();
      const safeService = new AuthServiceImpl(
        repository,
        validator,
        hasher,
        logger,
        refreshRepo,
        {},
        failingNotifications,
      );

      const { user, verificationToken } = await safeService.register(
        registrationFor('resiliente@mail.escuelaing.edu.co'),
      );
      expect(user.id).toBeDefined();
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain(verificationToken);
    });
  });

  describe('cuentas sin contraseña (Microsoft Entra ID) e interruptor allowLocalLogin', () => {
    it('rechaza login local con 401 sin verificar hash cuando passwordHash es null', async () => {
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

    it('no genera token de recuperación en forgotPassword para cuentas sin contraseña', async () => {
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

    it('rechaza resetPassword si la cuenta no tiene contraseña local', async () => {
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

    it('impide login local si allowLocalLogin es false', async () => {
      const user = buildUser();
      repository.users.set(user.id!, user);
      const ssoOnlyService = new AuthServiceImpl(repository, validator, hasher, logger, refreshRepo, {
        allowLocalLogin: false,
      });

      await expect(ssoOnlyService.login({ email: user.email, password: 'Secret123' })).rejects.toThrow(
        ForbiddenException,
      );
    });
  });
});

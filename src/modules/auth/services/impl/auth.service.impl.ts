import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { buildVerificationNotificationDraft } from '../../../../shared/application/event-notification-payloads';
import type { ITransactionalOutboxWriter } from '../../../../shared/application/outbox';
import type { IUnitOfWork } from '../../../../shared/application/unit-of-work';
import {
  BadRequestException,
  BusinessRuleException,
  ForbiddenException,
  LocalAuthDisabledException,
  ResourceNotFoundException,
  UnauthorizedException,
} from '../../../../shared/errors/app.exception';
import {
  projectCompatibilityRole,
  resolveAccountAffiliation,
} from '../../../../shared/security/identity';
import type { INotificationsService } from '../../../notifications';
import type { AppLogger } from '../../../../shared/utils/logger';
import {
  computeRotatedRefreshExpiration,
  createInitialSessionWindow,
} from '../../models/domain/session-policy';
import type { AuditLogEntry, IPasswordHasher, UserRegistration } from '../../models/domain/types';
import { User } from '../../models/domain/user';
import type { IUserRepository } from '../../repositories/user.repository';
import type { IRefreshTokenRepository } from '../../repositories/refresh-token.repository';
import type { IAuthValidator } from '../../validators/auth.validator';
import type { IAuthService, LoginParams, LoginResult, RefreshResult } from '../auth.service';

export interface AuthServiceOptions {
  requireEmailVerification?: boolean;
  allowLocalRegistration?: boolean;
  allowLocalLogin?: boolean;
  /** Optional clock provider for deterministic session lifetime tests. */
  now?: () => Date;
  /** Sliding renewal window capped by the 24-hour absolute ceiling. */
  refreshWindowMs?: number;
}

export class AuthServiceImpl implements IAuthService {
  constructor(
    private readonly userRepository: IUserRepository,
    private readonly validator: IAuthValidator,
    private readonly passwordHasher: IPasswordHasher,
    private readonly logger: AppLogger,
    private readonly refreshTokenRepository?: IRefreshTokenRepository,
    private readonly options: AuthServiceOptions = {},
    private readonly notificationsService?: INotificationsService,
    private readonly unitOfWork?: IUnitOfWork,
    private readonly outboxWriter?: ITransactionalOutboxWriter,
  ) {}

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  async register(registration: UserRegistration, ipAddress = 'internal'): Promise<{ user: User; verificationToken: string }> {
    if (this.options.allowLocalRegistration === false) {
      throw new LocalAuthDisabledException();
    }

    await this.validator.validateRegistration(registration.email);

    // Do not derive institutional affiliation from unverified addresses; start with neutral ESTUDIANTE base.
    const initialAffiliation = resolveAccountAffiliation(registration.email, false);
    const verificationToken = randomUUID();
    const tokenExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 horas
    const passwordHash = await this.passwordHasher.hash(registration.password);

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      const created = await this.unitOfWork.execute(async (tx) => {
        const persisted = await this.userRepository.create(
          new User({
            email: registration.email,
            passwordHash,
            affiliation: initialAffiliation,
            capabilities: [],
            isActive: true,
            isEmailVerified: false,
            emailVerificationToken: verificationToken,
            emailVerificationExpiresAt: tokenExpiresAt,
            profile: registration.profile,
          }),
          undefined,
          tx,
        );

        if (persisted.id) {
          await this.userRepository.logAudit(
            {
              actorId: persisted.id,
              action: 'USER_REGISTERED',
              targetEntity: 'User',
              targetId: persisted.id,
              payload: { email: persisted.email, role: persisted.role },
              ipAddress,
            },
            tx,
          );
          await outboxWriter.enqueue(
            tx,
            buildVerificationNotificationDraft({
              userId: persisted.id,
              email: persisted.email,
              verificationToken,
              mode: 'register',
            }),
          );
        }

        return persisted;
      });
      return { user: created, verificationToken };
    }

    const created = await this.userRepository.create(
      new User({
        email: registration.email,
        passwordHash,
        affiliation: initialAffiliation,
        capabilities: [],
        isActive: true,
        isEmailVerified: false,
        emailVerificationToken: verificationToken,
        emailVerificationExpiresAt: tokenExpiresAt,
        profile: registration.profile,
      }),
    );

    if (created.id) {
      await this.audit({
        actorId: created.id,
        action: 'USER_REGISTERED',
        targetEntity: 'User',
        targetId: created.id,
        payload: { email: created.email, role: created.role },
        ipAddress,
      });
      await this.dispatchVerificationEmail(created.id, created.email, verificationToken);
    }

    return { user: created, verificationToken };
  }

  async login(params: LoginParams): Promise<LoginResult> {
    if (this.options.allowLocalLogin === false) {
      throw new LocalAuthDisabledException();
    }

    const user = await this.userRepository.findByEmail(params.email);
    if (!user) {
      throw new UnauthorizedException('Credenciales inválidas o cuenta inactiva.');
    }

    this.validator.validateUserActive(user);

    // RN-010 / RNF-SEG-04: Account lockout after 5 consecutive failed login attempts
    if (user.isLocked()) {
      throw new UnauthorizedException(
        'Cuenta bloqueada temporalmente por múltiples intentos fallidos (15 minutos). Intente más tarde.',
      );
    }

    // Accounts provisioned without a local password (Microsoft Entra ID) cannot use password login.
    if (!user.passwordHash) {
      throw new UnauthorizedException('Credenciales inválidas o cuenta inactiva.');
    }

    const isValid = await this.passwordHasher.verify(user.passwordHash, params.password);
    if (!isValid) {
      if (user.id) {
        const nextAttempts = user.failedLoginAttempts + 1;
        const lockUntil = nextAttempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000) : null;
        await this.userRepository.updateLockout(user.id, nextAttempts, lockUntil);

        if (lockUntil) {
          await this.audit({
            actorId: user.id,
            action: 'USER_ACCOUNT_LOCKED',
            targetEntity: 'User',
            targetId: user.id,
            payload: { attempts: nextAttempts, lockedUntil: lockUntil.toISOString() },
            ipAddress: params.ipAddress ?? 'internal',
          });
          throw new UnauthorizedException(
            'Cuenta bloqueada temporalmente por 5 intentos fallidos consecutivos (15 minutos).',
          );
        }
      }
      throw new UnauthorizedException('Credenciales inválidas o cuenta inactiva.');
    }

    // Login exitoso: restablecer intentos fallidos
    if (user.id && (user.failedLoginAttempts > 0 || user.lockedUntil)) {
      await this.userRepository.updateLockout(user.id, 0, null);
    }

    if (this.options.requireEmailVerification && !user.isEmailVerified) {
      if (user.id) {
        await this.audit({
          actorId: user.id,
          action: 'USER_LOGIN_UNVERIFIED',
          targetEntity: 'User',
          targetId: user.id,
          payload: { email: user.email },
          ipAddress: params.ipAddress ?? 'internal',
        });
      }
      throw new ForbiddenException('Debes verificar tu correo institucional antes de iniciar sesión.');
    }

    const now = this.now();
    const rawRefreshToken = randomBytes(32).toString('hex');
    const sessionWindow = createInitialSessionWindow(now, this.options.refreshWindowMs);
    if (user.id && this.refreshTokenRepository) {
      const tokenHash = this.hashToken(rawRefreshToken);
      await this.refreshTokenRepository.create({
        userId: user.id,
        tokenHash,
        expiresAt: sessionWindow.expiresAt,
        sessionStartedAt: sessionWindow.sessionStartedAt,
        absoluteExpiresAt: sessionWindow.absoluteExpiresAt,
      });
    }

    if (user.id) {
      await this.audit({
        actorId: user.id,
        action: 'USER_LOGIN',
        targetEntity: 'User',
        targetId: user.id,
        payload: { email: user.email },
        ipAddress: params.ipAddress ?? 'internal',
      });
    }

    return {
      user,
      refreshToken: rawRefreshToken,
      expiresAt: sessionWindow.expiresAt,
      absoluteExpiresAt: sessionWindow.absoluteExpiresAt,
      issuedAt: now,
    };
  }

  async logout(refreshToken?: string, userId?: string, ipAddress = 'internal'): Promise<void> {
    if (refreshToken && this.refreshTokenRepository) {
      const tokenHash = this.hashToken(refreshToken);
      const record = await this.refreshTokenRepository.findByTokenHash(tokenHash);
      if (record) {
        await this.refreshTokenRepository.revoke(record.id);
      }
    }

    if (userId) {
      await this.audit({
        actorId: userId,
        action: 'USER_LOGOUT',
        targetEntity: 'User',
        targetId: userId,
        payload: {},
        ipAddress,
      });
    }
  }

  async refreshToken(token: string): Promise<RefreshResult> {
    if (!this.refreshTokenRepository) {
      throw new UnauthorizedException('Servicio de renovación no configurado.');
    }

    const now = this.now();
    const tokenHash = this.hashToken(token);
    const record = await this.refreshTokenRepository.findByTokenHash(tokenHash);

    if (!record || record.isRevoked || record.expiresAt <= now || record.absoluteExpiresAt <= now) {
      if (record?.isRevoked) {
        // Detect reuse of a rotated token and revoke the user's entire session family.
        await this.refreshTokenRepository.revokeAllForUser(record.userId);
        await this.audit({
          actorId: record.userId,
          action: 'REFRESH_TOKEN_REUSE_DETECTED',
          targetEntity: 'User',
          targetId: record.userId,
          payload: { reason: 'revoked_refresh_token_reused' },
          ipAddress: 'internal',
        });
        this.logger.warn({ userId: record.userId }, 'Revoked refresh token reuse detected; all user sessions revoked.');
      }
      throw new UnauthorizedException('Token de renovación inválido o expirado.');
    }

    const user = await this.userRepository.findById(record.userId);
    if (!user || !user.isActive) {
      await this.refreshTokenRepository.revokeAllForUser(record.userId);
      throw new UnauthorizedException('Usuario no válido o inactivo.');
    }

    // Rotate token while preserving the original initial session boundary (`absoluteExpiresAt`).
    const newRawToken = randomBytes(32).toString('hex');
    const newTokenHash = this.hashToken(newRawToken);
    const newExpiresAt = computeRotatedRefreshExpiration(
      now,
      record.absoluteExpiresAt,
      this.options.refreshWindowMs,
    );

    await this.refreshTokenRepository.revoke(record.id, newTokenHash);
    await this.refreshTokenRepository.create({
      userId: user.id!,
      tokenHash: newTokenHash,
      expiresAt: newExpiresAt,
      sessionStartedAt: record.sessionStartedAt,
      absoluteExpiresAt: record.absoluteExpiresAt,
    });

    return {
      user,
      newRefreshToken: newRawToken,
      expiresAt: newExpiresAt,
      absoluteExpiresAt: record.absoluteExpiresAt,
      issuedAt: now,
    };
  }

  async forgotPassword(email: string, ipAddress = 'internal'): Promise<{ resetToken: string | null }> {
    if (this.options.allowLocalLogin === false) {
      throw new LocalAuthDisabledException();
    }

    const user = await this.userRepository.findByEmail(email);
    if (!user || !user.id || !user.isActive || !user.hasLocalPassword()) {
      return { resetToken: null };
    }

    const resetToken = randomUUID();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1-hour expiration window
    await this.userRepository.setPasswordResetToken(user.id, resetToken, expiresAt);

    await this.audit({
      actorId: user.id,
      action: 'PASSWORD_RESET_REQUESTED',
      targetEntity: 'User',
      targetId: user.id,
      payload: { email },
      ipAddress,
    });

    return { resetToken };
  }

  async resetPassword(token: string, newPassword: string, ipAddress = 'internal'): Promise<void> {
    if (this.options.allowLocalLogin === false) {
      throw new LocalAuthDisabledException();
    }

    const user = await this.userRepository.findByPasswordResetToken(token);
    if (!user || !user.id || !user.hasLocalPassword()) {
      throw new BadRequestException('Token de recuperación inválido o expirado.');
    }

    const newHash = await this.passwordHasher.hash(newPassword);
    await this.userRepository.updatePassword(user.id, newHash);

    // Revoke all previous sessions
    if (this.refreshTokenRepository) {
      await this.refreshTokenRepository.revokeAllForUser(user.id);
    }

    await this.audit({
      actorId: user.id,
      action: 'PASSWORD_RESET_COMPLETED',
      targetEntity: 'User',
      targetId: user.id,
      payload: {},
      ipAddress,
    });
  }

  async verifyEmail(token: string, ipAddress = 'internal'): Promise<void> {
    if (this.options.allowLocalRegistration === false) {
      throw new LocalAuthDisabledException();
    }

    const user = await this.userRepository.findByEmailVerificationToken(token);
    if (!user || !user.id) {
      throw new ResourceNotFoundException('Token de verificación inválido o expirado.');
    }

    const verifiedAffiliation = resolveAccountAffiliation(user.email, true);
    const projectedRole = projectCompatibilityRole(verifiedAffiliation, user.capabilities);
    await this.userRepository.markEmailAsVerified(user.id, verifiedAffiliation, projectedRole);

    await this.audit({
      actorId: user.id,
      action: 'EMAIL_VERIFIED',
      targetEntity: 'User',
      targetId: user.id,
      payload: { email: user.email },
      ipAddress,
    });
  }

  async resendVerification(email: string, ipAddress = 'internal'): Promise<{ verificationToken: string }> {
    if (this.options.allowLocalRegistration === false) {
      throw new LocalAuthDisabledException();
    }

    const user = await this.userRepository.findByEmail(email);
    if (!user || !user.id) {
      throw new ResourceNotFoundException('Usuario no encontrado.');
    }
    if (user.isEmailVerified) {
      throw new BusinessRuleException('El correo electrónico ya ha sido verificado.');
    }

    const verificationToken = randomUUID();
    const tokenExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      const targetUserId = user.id;
      const targetEmail = user.email;
      await this.unitOfWork.execute(async (tx) => {
        await this.userRepository.setEmailVerificationToken(targetUserId, verificationToken, tokenExpiresAt, tx);
        await this.userRepository.logAudit(
          {
            actorId: targetUserId,
            action: 'EMAIL_VERIFICATION_RESENT',
            targetEntity: 'User',
            targetId: targetUserId,
            payload: { email },
            ipAddress,
          },
          tx,
        );
        await outboxWriter.enqueue(
          tx,
          buildVerificationNotificationDraft({
            userId: targetUserId,
            email: targetEmail,
            verificationToken,
            mode: 'resend',
          }),
        );
      });
      return { verificationToken };
    }

    await this.userRepository.setEmailVerificationToken(user.id, verificationToken, tokenExpiresAt);

    await this.audit({
      actorId: user.id,
      action: 'EMAIL_VERIFICATION_RESENT',
      targetEntity: 'User',
      targetId: user.id,
      payload: { email },
      ipAddress,
    });

    await this.dispatchVerificationEmail(user.id, user.email, verificationToken);

    return { verificationToken };
  }

  getUserById(id: string): Promise<User> {
    return this.getUserByIdImpl(id);
  }

  private async getUserByIdImpl(id: string): Promise<User> {
    const user = await this.userRepository.findById(id);
    if (!user) {
      throw new ResourceNotFoundException('Usuario no encontrado.');
    }
    return user;
  }

  private async dispatchVerificationEmail(userId: string, email: string, verificationToken: string): Promise<void> {
    if (!this.notificationsService) return;
    await this.notificationsService.enqueueNotification({
      userId,
      email,
      title: 'Verifica tu correo institucional',
      message: `Usa este código para verificar tu cuenta en ECI-MyCampus: ${verificationToken}`,
      type: 'VERIFICACION_CORREO',
    });
  }

  private async audit(entry: AuditLogEntry): Promise<void> {
    try {
      await this.userRepository.logAudit(entry);
    } catch (err) {
      this.logger.error({ err, entry }, 'Failed to record audit log entry');
    }
  }
}

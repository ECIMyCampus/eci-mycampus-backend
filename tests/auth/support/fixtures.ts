import type { AppLogger } from '../../../src/shared/utils/logger';
import type { AuditLogEntry, IPasswordHasher } from '../../../src/modules/auth/models/domain/types';
import { User, UserProfile, type UserProps } from '../../../src/modules/auth/models/domain/user';
import type { IUserRepository } from '../../../src/modules/auth/repositories/user.repository';
import type {
  CreateRefreshTokenInput,
  IRefreshTokenRepository,
  RefreshTokenRecord,
} from '../../../src/modules/auth/repositories/refresh-token.repository';

export const silentLogger: AppLogger = { info() {}, warn() {}, error() {} };

export class MockPasswordHasher implements IPasswordHasher {
  async hash(password: string): Promise<string> {
    return `hashed_${password}`;
  }

  async verify(hash: string, plain: string): Promise<boolean> {
    return hash === `hashed_${plain}`;
  }
}

export function buildUser(overrides: Partial<UserProps> = {}): User {
  const profile = new UserProfile({
    fullName: 'Estudiante Prueba',
    facultyId: 'fac-sistemas',
    academicProgram: 'Ingeniería de Sistemas',
    interests: ['Inteligencia Artificial', 'Robótica'],
    avatarUrl: null,
    isAuthorizedOrganizer: false,
    habeasDataAcceptedAt: new Date('2026-01-01T00:00:00.000Z'),
  });

  return new User({
    id: 'user-uuid-1',
    email: 'estudiante.prueba@mail.escuelaing.edu.co',
    passwordHash: 'hashed_Secret123',
    role: 'ESTUDIANTE',
    isActive: true,
    isEmailVerified: false,
    profile,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  });
}

export class InMemoryUserRepository implements IUserRepository {
  readonly users = new Map<string, User>();
  readonly auditLogs: AuditLogEntry[] = [];
  private sequence = 0;

  async findByEmail(email: string): Promise<User | null> {
    for (const user of this.users.values()) {
      if (user.email.toLowerCase() === email.toLowerCase()) {
        return user;
      }
    }
    return null;
  }

  async findById(id: string): Promise<User | null> {
    return this.users.get(id) ?? null;
  }

  async findByMicrosoftOid(microsoftOid: string): Promise<User | null> {
    for (const user of this.users.values()) {
      if (user.microsoftOid === microsoftOid) {
        return user;
      }
    }
    return null;
  }

  async existsByEmail(email: string): Promise<boolean> {
    const user = await this.findByEmail(email);
    return user !== null;
  }

  async create(user: User): Promise<User> {
    const id = user.id ?? `user-${++this.sequence}`;
    const saved = new User({
      ...user,
      id,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    this.users.set(id, saved);
    return saved;
  }

  async update(user: User): Promise<User> {
    if (!user.id) throw new Error('Usuario sin ID');
    this.users.set(user.id, user);
    return user;
  }

  async updatePassword(userId: string, newPasswordHash: string): Promise<void> {
    const user = this.users.get(userId);
    if (user) {
      this.users.set(
        userId,
        new User({
          ...user,
          passwordHash: newPasswordHash,
          passwordResetToken: null,
          passwordResetExpiresAt: null,
        }),
      );
    }
  }

  async updateLockout(userId: string, failedAttempts: number, lockedUntil: Date | null): Promise<void> {
    const user = this.users.get(userId);
    if (user) {
      this.users.set(
        userId,
        new User({
          ...user,
          failedLoginAttempts: failedAttempts,
          lockedUntil,
        }),
      );
    }
  }

  async setPasswordResetToken(userId: string, token: string, expiresAt: Date): Promise<void> {
    const user = this.users.get(userId);
    if (user) {
      this.users.set(
        userId,
        new User({
          ...user,
          passwordResetToken: token,
          passwordResetExpiresAt: expiresAt,
        }),
      );
    }
  }

  async findByPasswordResetToken(token: string): Promise<User | null> {
    for (const user of this.users.values()) {
      if (
        user.passwordResetToken === token &&
        user.passwordResetExpiresAt &&
        user.passwordResetExpiresAt > new Date()
      ) {
        return user;
      }
    }
    return null;
  }

  async clearPasswordResetToken(userId: string): Promise<void> {
    const user = this.users.get(userId);
    if (user) {
      this.users.set(
        userId,
        new User({
          ...user,
          passwordResetToken: null,
          passwordResetExpiresAt: null,
        }),
      );
    }
  }

  async setEmailVerificationToken(userId: string, token: string, expiresAt: Date): Promise<void> {
    const user = this.users.get(userId);
    if (user) {
      this.users.set(
        userId,
        new User({
          ...user,
          emailVerificationToken: token,
          emailVerificationExpiresAt: expiresAt,
        }),
      );
    }
  }

  async findByEmailVerificationToken(token: string): Promise<User | null> {
    for (const user of this.users.values()) {
      if (
        user.emailVerificationToken === token &&
        user.emailVerificationExpiresAt &&
        user.emailVerificationExpiresAt > new Date()
      ) {
        return user;
      }
    }
    return null;
  }

  async markEmailAsVerified(userId: string): Promise<void> {
    const user = this.users.get(userId);
    if (user) {
      this.users.set(
        userId,
        new User({
          ...user,
          isEmailVerified: true,
          emailVerificationToken: null,
          emailVerificationExpiresAt: null,
        }),
      );
    }
  }

  async logAudit(entry: AuditLogEntry): Promise<void> {
    this.auditLogs.push(entry);
  }
}

export class InMemoryRefreshTokenRepository implements IRefreshTokenRepository {
  readonly tokens = new Map<string, RefreshTokenRecord>();
  private seq = 0;

  async create(input: CreateRefreshTokenInput): Promise<RefreshTokenRecord> {
    const id = `rt-${++this.seq}`;
    const record: RefreshTokenRecord = {
      id,
      userId: input.userId,
      tokenHash: input.tokenHash,
      isRevoked: false,
      expiresAt: input.expiresAt,
      sessionStartedAt: input.sessionStartedAt,
      absoluteExpiresAt: input.absoluteExpiresAt,
      createdAt: new Date(),
      replacedBy: null,
    };
    this.tokens.set(id, record);
    return record;
  }

  async findByTokenHash(tokenHash: string): Promise<RefreshTokenRecord | null> {
    for (const t of this.tokens.values()) {
      if (t.tokenHash === tokenHash) return t;
    }
    return null;
  }

  async revoke(id: string, replacedBy?: string): Promise<void> {
    const record = this.tokens.get(id);
    if (record) {
      record.isRevoked = true;
      record.replacedBy = replacedBy ?? null;
    }
  }

  async revokeAllForUser(userId: string): Promise<void> {
    for (const t of this.tokens.values()) {
      if (t.userId === userId) {
        t.isRevoked = true;
      }
    }
  }
}

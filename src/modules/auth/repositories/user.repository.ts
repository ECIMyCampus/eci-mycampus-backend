import type { AuditLogEntry } from '../models/domain/types';
import type { User } from '../models/domain/user';

export interface IUserRepository {
  findByEmail(email: string): Promise<User | null>;
  findById(id: string): Promise<User | null>;
  findByMicrosoftOid(microsoftOid: string): Promise<User | null>;
  existsByEmail(email: string): Promise<boolean>;
  create(user: User): Promise<User>;
  update(user: User): Promise<User>;
  updatePassword(userId: string, newPasswordHash: string): Promise<void>;
  updateLockout(userId: string, failedAttempts: number, lockedUntil: Date | null): Promise<void>;
  setPasswordResetToken(userId: string, token: string, expiresAt: Date): Promise<void>;
  findByPasswordResetToken(token: string): Promise<User | null>;
  clearPasswordResetToken(userId: string): Promise<void>;
  setEmailVerificationToken(userId: string, token: string, expiresAt: Date): Promise<void>;
  findByEmailVerificationToken(token: string): Promise<User | null>;
  markEmailAsVerified(userId: string): Promise<void>;
  logAudit(entry: AuditLogEntry): Promise<void>;
}

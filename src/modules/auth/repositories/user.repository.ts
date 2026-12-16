import type { TransactionContext } from '../../../shared/application/unit-of-work';
import type { ActorSessionState, UserAffiliation, UserRole } from '../../../shared/security/identity';
import type { AuditLogEntry } from '../models/domain/types';
import type { User } from '../models/domain/user';

export interface CreateUserOptions {
  bootstrapAdminEmails?: readonly string[];
}

export interface MicrosoftSignInSync {
  userId: string;
  microsoftOid: string;
  microsoftTenantId: string;
  lastLoginAt: Date;
  affiliation: UserAffiliation;
  bootstrapAdminEmails?: readonly string[];
}

export interface IUserRepository {
  findByEmail(email: string): Promise<User | null>;
  findById(id: string): Promise<User | null>;
  findSessionStateById(id: string): Promise<ActorSessionState | null>;
  findByMicrosoftOid(microsoftOid: string): Promise<User | null>;
  existsByEmail(email: string): Promise<boolean>;
  create(user: User, options?: CreateUserOptions, tx?: TransactionContext): Promise<User>;
  update(user: User): Promise<User>;
  syncMicrosoftSignIn(params: MicrosoftSignInSync): Promise<User>;
  updatePassword(userId: string, newPasswordHash: string): Promise<void>;
  updateLockout(userId: string, failedAttempts: number, lockedUntil: Date | null): Promise<void>;
  setPasswordResetToken(userId: string, token: string, expiresAt: Date): Promise<void>;
  findByPasswordResetToken(token: string): Promise<User | null>;
  clearPasswordResetToken(userId: string): Promise<void>;
  setEmailVerificationToken(
    userId: string,
    token: string,
    expiresAt: Date,
    tx?: TransactionContext,
  ): Promise<void>;
  findByEmailVerificationToken(token: string): Promise<User | null>;
  markEmailAsVerified(userId: string, verifiedAffiliation?: UserAffiliation, projectedRole?: UserRole): Promise<void>;
  logAudit(entry: AuditLogEntry, tx?: TransactionContext): Promise<void>;
}

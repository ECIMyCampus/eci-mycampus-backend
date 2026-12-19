import type { Prisma, PrismaClient } from '@prisma/client';
import type { TransactionContext } from '../../../../shared/application/unit-of-work';
import {
  runInPrismaTransaction,
  unwrapTransactionClient,
} from '../../../../shared/persistence/prisma-transaction';
import { getAuditCorrelationFields } from '../../../../shared/persistence/prisma-audit-correlation';
import {
  BOOTSTRAP_ADMIN_CAPABILITIES,
  computeIsAuthorizedOrganizer,
  normalizeCapabilities,
  projectCompatibilityRole,
  type ActorSessionState,
  type UserAffiliation,
  type UserCapability,
  type UserRole,
} from '../../../../shared/security/identity';
import { UserEntityMapper } from '../../mappers/user-entity.mapper';
import type { AuditLogEntry } from '../../models/domain/types';
import type { User } from '../../models/domain/user';
import type { CreateUserOptions, IUserRepository, MicrosoftSignInSync } from '../user.repository';

const USER_RELATIONS_INCLUDE = {
  profile: true,
  capabilities: {
    select: { capability: true },
  },
} as const;

const ADMIN_GOVERNANCE_LOCK_KEY = 'eci_mycampus_admin_governance';

export class PrismaUserRepository implements IUserRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly entityMapper: UserEntityMapper,
  ) {}

  async findByEmail(email: string): Promise<User | null> {
    const entity = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase() },
      include: USER_RELATIONS_INCLUDE,
    });
    return entity ? this.entityMapper.toDomain(entity) : null;
  }

  async findById(id: string): Promise<User | null> {
    const entity = await this.prisma.user.findUnique({
      where: { id },
      include: USER_RELATIONS_INCLUDE,
    });
    return entity ? this.entityMapper.toDomain(entity) : null;
  }

  async findSessionStateById(id: string): Promise<ActorSessionState | null> {
    const entity = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        isActive: true,
        tokenVersion: true,
        affiliation: true,
        capabilities: {
          select: { capability: true },
        },
      },
    });
    if (!entity) return null;

    return {
      id: entity.id,
      isActive: entity.isActive,
      tokenVersion: entity.tokenVersion,
      affiliation: entity.affiliation,
      permissions: normalizeCapabilities(entity.capabilities.map((c) => c.capability)),
    };
  }

  async findByMicrosoftOid(microsoftOid: string): Promise<User | null> {
    const entity = await this.prisma.user.findUnique({
      where: { microsoftOid },
      include: USER_RELATIONS_INCLUDE,
    });
    return entity ? this.entityMapper.toDomain(entity) : null;
  }

  async existsByEmail(email: string): Promise<boolean> {
    const count = await this.prisma.user.count({
      where: { email: email.toLowerCase() },
    });
    return count > 0;
  }

  private isBootstrapCandidate(email: string, isEmailVerified: boolean, bootstrapAdminEmails?: readonly string[]): boolean {
    if (!isEmailVerified || !bootstrapAdminEmails || bootstrapAdminEmails.length === 0) return false;
    return bootstrapAdminEmails.includes(email.toLowerCase());
  }

  async create(user: User, options?: CreateUserOptions, txContext?: TransactionContext): Promise<User> {
    const createInClient = async (db: Prisma.TransactionClient | PrismaClient, capabilities: UserCapability[]): Promise<User> => {
      const normalized = normalizeCapabilities(capabilities);
      const role = projectCompatibilityRole(user.affiliation, normalized);
      const isOrganizer = computeIsAuthorizedOrganizer(normalized);

      const createInput: Prisma.UserCreateInput = {
        email: user.email,
        passwordHash: user.passwordHash,
        microsoftOid: user.microsoftOid,
        microsoftTenantId: user.microsoftTenantId,
        lastLoginAt: user.lastLoginAt,
        affiliation: user.affiliation,
        tokenVersion: user.tokenVersion,
        role,
        isActive: user.isActive,
        isEmailVerified: user.isEmailVerified,
        failedLoginAttempts: user.failedLoginAttempts,
        lockedUntil: user.lockedUntil,
        passwordResetToken: user.passwordResetToken,
        passwordResetExpiresAt: user.passwordResetExpiresAt,
        emailVerificationToken: user.emailVerificationToken,
        emailVerificationExpiresAt: user.emailVerificationExpiresAt,
        ...(normalized.length > 0
          ? {
              capabilities: {
                createMany: {
                  data: normalized.map((capability) => ({ capability })),
                  skipDuplicates: true,
                },
              },
            }
          : {}),
      };

      if (user.profile) {
        createInput.profile = {
          create: {
            fullName: user.profile.fullName,
            facultyId: user.profile.facultyId,
            academicProgram: user.profile.academicProgram,
            semester: user.profile.semester,
            interests: user.profile.interests,
            avatarUrl: user.profile.avatarUrl,
            useMicrosoftPhoto: user.profile.useMicrosoftPhoto,
            emailReminders: user.profile.emailReminders,
            isAuthorizedOrganizer: isOrganizer,
            habeasDataAcceptedAt: user.profile.habeasDataAcceptedAt,
            dataConsentVersion: user.profile.dataConsentVersion,
            dataConsentAt: user.profile.dataConsentAt,
          },
        };
      }

      const created = await db.user.create({
        data: createInput,
        include: USER_RELATIONS_INCLUDE,
      });
      return this.entityMapper.toDomain(created);
    };

    if (this.isBootstrapCandidate(user.email, user.isEmailVerified, options?.bootstrapAdminEmails)) {
      return runInPrismaTransaction(this.prisma, txContext, async (tx) => {
        // Transaction-scoped lock (PgBouncer safe) serializes concurrent bootstrap attempts.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ADMIN_GOVERNANCE_LOCK_KEY}))`;
        const activeAdmins = await tx.userCapability.count({
          where: {
            capability: 'ADMINISTRADOR',
            user: { isActive: true },
          },
        });
        const capabilities =
          activeAdmins === 0 ? [...new Set([...user.capabilities, ...BOOTSTRAP_ADMIN_CAPABILITIES])] : [...user.capabilities];
        return createInClient(tx, capabilities);
      });
    }

    const dbClient = txContext
      ? unwrapTransactionClient<Prisma.TransactionClient>(txContext)
      : this.prisma;
    return createInClient(dbClient, [...user.capabilities]);
  }

  async syncMicrosoftSignIn(params: MicrosoftSignInSync): Promise<User> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.user.findUniqueOrThrow({
        where: { id: params.userId },
        include: USER_RELATIONS_INCLUDE,
      });

      const isCandidate = this.isBootstrapCandidate(existing.email, true, params.bootstrapAdminEmails);
      if (isCandidate && existing.isActive) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ADMIN_GOVERNANCE_LOCK_KEY}))`;
        const activeAdmins = await tx.userCapability.count({
          where: {
            capability: 'ADMINISTRADOR',
            user: { isActive: true },
          },
        });
        if (activeAdmins === 0) {
          await tx.userCapability.createMany({
            data: BOOTSTRAP_ADMIN_CAPABILITIES.map((capability) => ({
              userId: params.userId,
              capability,
            })),
            skipDuplicates: true,
          });
        }
      }

      const persistedCaps = await tx.userCapability.findMany({
        where: { userId: params.userId },
        select: { capability: true },
      });
      const normalizedCaps = normalizeCapabilities(persistedCaps.map((c) => c.capability));
      const role = projectCompatibilityRole(params.affiliation, normalizedCaps);
      const isOrganizer = computeIsAuthorizedOrganizer(normalizedCaps);

      const updated = await tx.user.update({
        where: { id: params.userId },
        data: {
          microsoftOid: params.microsoftOid,
          microsoftTenantId: params.microsoftTenantId,
          lastLoginAt: params.lastLoginAt,
          isEmailVerified: true,
          affiliation: params.affiliation,
          role,
          ...(existing.profile
            ? {
                profile: {
                  update: {
                    isAuthorizedOrganizer: isOrganizer,
                  },
                },
              }
            : {}),
        },
        include: USER_RELATIONS_INCLUDE,
      });

      return this.entityMapper.toDomain(updated);
    });
  }

  async update(user: User): Promise<User> {
    if (!user.id) throw new Error('Cannot update user without a persisted id.');

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: {
        affiliation: user.affiliation,
        role: user.role,
        microsoftOid: user.microsoftOid,
        microsoftTenantId: user.microsoftTenantId,
        lastLoginAt: user.lastLoginAt,
        isActive: user.isActive,
        isEmailVerified: user.isEmailVerified,
        failedLoginAttempts: user.failedLoginAttempts,
        lockedUntil: user.lockedUntil,
        profile: user.profile
          ? {
              upsert: {
                create: {
                  fullName: user.profile.fullName,
                  facultyId: user.profile.facultyId,
                  academicProgram: user.profile.academicProgram,
                  semester: user.profile.semester,
                  interests: user.profile.interests,
                  avatarUrl: user.profile.avatarUrl,
                  useMicrosoftPhoto: user.profile.useMicrosoftPhoto,
                  emailReminders: user.profile.emailReminders,
                  isAuthorizedOrganizer: user.isAuthorizedOrganizer,
                  habeasDataAcceptedAt: user.profile.habeasDataAcceptedAt,
                  dataConsentVersion: user.profile.dataConsentVersion,
                  dataConsentAt: user.profile.dataConsentAt,
                },
                update: {
                  fullName: user.profile.fullName,
                  facultyId: user.profile.facultyId,
                  academicProgram: user.profile.academicProgram,
                  semester: user.profile.semester,
                  interests: user.profile.interests,
                  avatarUrl: user.profile.avatarUrl,
                  useMicrosoftPhoto: user.profile.useMicrosoftPhoto,
                  emailReminders: user.profile.emailReminders,
                  isAuthorizedOrganizer: user.isAuthorizedOrganizer,
                  dataConsentVersion: user.profile.dataConsentVersion,
                  dataConsentAt: user.profile.dataConsentAt,
                },
              },
            }
          : undefined,
      },
      include: USER_RELATIONS_INCLUDE,
    });

    return this.entityMapper.toDomain(updated);
  }

  async updatePassword(userId: string, newPasswordHash: string): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        passwordHash: newPasswordHash,
        passwordResetToken: null,
        passwordResetExpiresAt: null,
      },
    });
  }

  async updateLockout(userId: string, failedAttempts: number, lockedUntil: Date | null): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        failedLoginAttempts: failedAttempts,
        lockedUntil,
      },
    });
  }

  async setPasswordResetToken(userId: string, token: string, expiresAt: Date): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        passwordResetToken: token,
        passwordResetExpiresAt: expiresAt,
      },
    });
  }

  async findByPasswordResetToken(token: string): Promise<User | null> {
    const entity = await this.prisma.user.findFirst({
      where: {
        passwordResetToken: token,
        passwordResetExpiresAt: { gt: new Date() },
      },
      include: USER_RELATIONS_INCLUDE,
    });
    return entity ? this.entityMapper.toDomain(entity) : null;
  }

  async clearPasswordResetToken(userId: string): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        passwordResetToken: null,
        passwordResetExpiresAt: null,
      },
    });
  }

  async setEmailVerificationToken(
    userId: string,
    token: string,
    expiresAt: Date,
    txContext?: TransactionContext,
  ): Promise<void> {
    const db = txContext
      ? unwrapTransactionClient<Prisma.TransactionClient>(txContext)
      : this.prisma;
    await db.user.update({
      where: { id: userId },
      data: {
        emailVerificationToken: token,
        emailVerificationExpiresAt: expiresAt,
      },
    });
  }

  async findByEmailVerificationToken(token: string): Promise<User | null> {
    const entity = await this.prisma.user.findFirst({
      where: {
        emailVerificationToken: token,
        emailVerificationExpiresAt: { gt: new Date() },
      },
      include: USER_RELATIONS_INCLUDE,
    });
    return entity ? this.entityMapper.toDomain(entity) : null;
  }

  async markEmailAsVerified(
    userId: string,
    verifiedAffiliation?: UserAffiliation,
    projectedRole?: UserRole,
  ): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        isEmailVerified: true,
        ...(verifiedAffiliation ? { affiliation: verifiedAffiliation } : {}),
        ...(projectedRole ? { role: projectedRole } : {}),
        emailVerificationToken: null,
        emailVerificationExpiresAt: null,
      },
    });
  }

  async logAudit(entry: AuditLogEntry, txContext?: TransactionContext): Promise<void> {
    const db = txContext
      ? unwrapTransactionClient<Prisma.TransactionClient>(txContext)
      : this.prisma;
    await db.auditLog.create({
      data: {
        actorId: entry.actorId,
        action: entry.action,
        targetEntity: entry.targetEntity,
        targetId: entry.targetId,
        payload: (entry.payload as Prisma.InputJsonValue) ?? undefined,
        ipAddress: entry.ipAddress,
        ...getAuditCorrelationFields(),
      },
    });
  }
}

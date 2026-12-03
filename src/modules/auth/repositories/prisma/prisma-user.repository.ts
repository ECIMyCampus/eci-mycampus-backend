import type { Prisma, PrismaClient } from '@prisma/client';
import { UserEntityMapper } from '../../mappers/user-entity.mapper';
import type { AuditLogEntry } from '../../models/domain/types';
import type { User } from '../../models/domain/user';
import type { IUserRepository } from '../user.repository';

export class PrismaUserRepository implements IUserRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly entityMapper: UserEntityMapper,
  ) {}

  async findByEmail(email: string): Promise<User | null> {
    const entity = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase() },
      include: { profile: true },
    });
    return entity ? this.entityMapper.toDomain(entity) : null;
  }

  async findById(id: string): Promise<User | null> {
    const entity = await this.prisma.user.findUnique({
      where: { id },
      include: { profile: true },
    });
    return entity ? this.entityMapper.toDomain(entity) : null;
  }

  async findByMicrosoftOid(microsoftOid: string): Promise<User | null> {
    const entity = await this.prisma.user.findUnique({
      where: { microsoftOid },
      include: { profile: true },
    });
    return entity ? this.entityMapper.toDomain(entity) : null;
  }

  async existsByEmail(email: string): Promise<boolean> {
    const count = await this.prisma.user.count({
      where: { email: email.toLowerCase() },
    });
    return count > 0;
  }

  async create(user: User): Promise<User> {
    const createInput: Prisma.UserCreateInput = {
      email: user.email,
      passwordHash: user.passwordHash,
      microsoftOid: user.microsoftOid,
      microsoftTenantId: user.microsoftTenantId,
      lastLoginAt: user.lastLoginAt,
      role: user.role,
      isActive: user.isActive,
      isEmailVerified: user.isEmailVerified,
      failedLoginAttempts: user.failedLoginAttempts,
      lockedUntil: user.lockedUntil,
      passwordResetToken: user.passwordResetToken,
      passwordResetExpiresAt: user.passwordResetExpiresAt,
      emailVerificationToken: user.emailVerificationToken,
      emailVerificationExpiresAt: user.emailVerificationExpiresAt,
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
          isAuthorizedOrganizer: user.profile.isAuthorizedOrganizer,
          habeasDataAcceptedAt: user.profile.habeasDataAcceptedAt,
          dataConsentVersion: user.profile.dataConsentVersion,
          dataConsentAt: user.profile.dataConsentAt,
        },
      };
    }

    const created = await this.prisma.user.create({
      data: createInput,
      include: { profile: true },
    });

    return this.entityMapper.toDomain(created);
  }

  async update(user: User): Promise<User> {
    if (!user.id) throw new Error('Usuario sin identificador persistido no se puede actualizar.');

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: {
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
                  isAuthorizedOrganizer: user.profile.isAuthorizedOrganizer,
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
                  isAuthorizedOrganizer: user.profile.isAuthorizedOrganizer,
                  dataConsentVersion: user.profile.dataConsentVersion,
                  dataConsentAt: user.profile.dataConsentAt,
                },
              },
            }
          : undefined,
      },
      include: { profile: true },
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
      include: { profile: true },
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

  async setEmailVerificationToken(userId: string, token: string, expiresAt: Date): Promise<void> {
    await this.prisma.user.update({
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
      include: { profile: true },
    });
    return entity ? this.entityMapper.toDomain(entity) : null;
  }

  async markEmailAsVerified(userId: string): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        isEmailVerified: true,
        emailVerificationToken: null,
        emailVerificationExpiresAt: null,
      },
    });
  }

  async logAudit(entry: AuditLogEntry): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        actorId: entry.actorId,
        action: entry.action,
        targetEntity: entry.targetEntity,
        targetId: entry.targetId,
        payload: (entry.payload as Prisma.InputJsonValue) ?? undefined,
        ipAddress: entry.ipAddress,
      },
    });
  }
}

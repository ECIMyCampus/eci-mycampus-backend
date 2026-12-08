import type {
  User as UserEntity,
  UserCapability as UserCapabilityEntity,
  UserProfile as UserProfileEntity,
} from '@prisma/client';
import { computeIsAuthorizedOrganizer, normalizeCapabilities } from '../../../shared/security/identity';
import { User, UserProfile } from '../models/domain/user';

type UserWithRelationsEntity = UserEntity & {
  profile: UserProfileEntity | null;
  capabilities?: Pick<UserCapabilityEntity, 'capability'>[];
};

/**
 * Mapper de persistencia (Domain <-> Prisma Entity).
 */
export class UserEntityMapper {
  toDomain(entity: UserWithRelationsEntity): User {
    const capabilities = normalizeCapabilities((entity.capabilities ?? []).map((item) => item.capability));
    const profile = entity.profile
      ? new UserProfile({
          userId: entity.profile.userId,
          fullName: entity.profile.fullName,
          facultyId: entity.profile.facultyId,
          academicProgram: entity.profile.academicProgram,
          semester: entity.profile.semester,
          interests: entity.profile.interests,
          avatarUrl: entity.profile.avatarUrl,
          useMicrosoftPhoto: entity.profile.useMicrosoftPhoto,
          emailReminders: entity.profile.emailReminders,
          isAuthorizedOrganizer: computeIsAuthorizedOrganizer(capabilities),
          habeasDataAcceptedAt: entity.profile.habeasDataAcceptedAt,
          dataConsentVersion: entity.profile.dataConsentVersion,
          dataConsentAt: entity.profile.dataConsentAt,
        })
      : null;

    return new User({
      id: entity.id,
      email: entity.email,
      passwordHash: entity.passwordHash,
      microsoftOid: entity.microsoftOid,
      microsoftTenantId: entity.microsoftTenantId,
      lastLoginAt: entity.lastLoginAt,
      affiliation: entity.affiliation,
      capabilities,
      tokenVersion: entity.tokenVersion,
      role: entity.role,
      isActive: entity.isActive,
      isEmailVerified: entity.isEmailVerified,
      failedLoginAttempts: entity.failedLoginAttempts,
      lockedUntil: entity.lockedUntil,
      passwordResetToken: entity.passwordResetToken,
      passwordResetExpiresAt: entity.passwordResetExpiresAt,
      emailVerificationToken: entity.emailVerificationToken,
      emailVerificationExpiresAt: entity.emailVerificationExpiresAt,
      profile,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    });
  }
}

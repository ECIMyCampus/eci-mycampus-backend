import { describe, expect, it } from 'vitest';
import { Argon2PasswordHasher } from '../../../src/modules/auth/adapters/impl/argon2-password-hasher';
import { UserEntityMapper } from '../../../src/modules/auth/mappers/user-entity.mapper';

describe('UserEntityMapper (Domain <-> Prisma)', () => {
  const mapper = new UserEntityMapper();

  it('correctly maps Prisma entity with profile to domain model', () => {
    // Arrange
    const now = new Date();
    const entity = {
      id: 'uuid-1',
      email: 'test@mail.escuelaing.edu.co',
      passwordHash: 'hash',
      microsoftOid: null,
      microsoftTenantId: null,
      lastLoginAt: null,
      isEmailVerified: true,
      role: 'ESTUDIANTE' as const,
      affiliation: 'ESTUDIANTE' as const,
      tokenVersion: 0,
      isActive: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      passwordResetToken: null,
      passwordResetExpiresAt: null,
      emailVerificationToken: null,
      emailVerificationExpiresAt: null,
      createdAt: now,
      updatedAt: now,
      capabilities: [{ capability: 'PUBLICADOR' as const }],
      profile: {
        userId: 'uuid-1',
        fullName: 'Test User',
        facultyId: 'fac-1',
        academicProgram: 'Ingeniería',
        semester: 6,
        interests: ['Tech'],
        avatarUrl: null,
        useMicrosoftPhoto: true,
        emailReminders: false,
        isAuthorizedOrganizer: true,
        habeasDataAcceptedAt: now,
        dataConsentVersion: '2026-1',
        dataConsentAt: now,
      },
    };

    // Act
    const domain = mapper.toDomain(entity);

    // Assert
    expect(domain.id).toBe('uuid-1');
    expect(domain.fullName).toBe('Test User');
    expect(domain.affiliation).toBe('ESTUDIANTE');
    expect(domain.capabilities).toEqual(['PUBLICADOR']);
    expect(domain.tokenVersion).toBe(0);
    expect(domain.isAuthorizedOrganizer).toBe(true);
    expect(domain.hasLocalPassword()).toBe(true);
    expect(domain.profile?.semester).toBe(6);
    expect(domain.profile?.useMicrosoftPhoto).toBe(true);
    expect(domain.profile?.emailReminders).toBe(false);
    expect(domain.profile?.dataConsentVersion).toBe('2026-1');
  });

  it('correctly maps Microsoft Prisma entity without password or profile', () => {
    // Arrange
    const now = new Date();
    const entity = {
      id: 'uuid-2',
      email: 'sinperfil@mail.escuelaing.edu.co',
      passwordHash: null,
      microsoftOid: 'oid-ms-123',
      microsoftTenantId: 'tenant-ms-456',
      lastLoginAt: now,
      isEmailVerified: true,
      role: 'ESTUDIANTE' as const,
      affiliation: 'ESTUDIANTE' as const,
      tokenVersion: 0,
      isActive: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      passwordResetToken: null,
      passwordResetExpiresAt: null,
      emailVerificationToken: null,
      emailVerificationExpiresAt: null,
      createdAt: now,
      updatedAt: now,
      capabilities: [],
      profile: null,
    };

    // Act
    const domain = mapper.toDomain(entity);

    // Assert
    expect(domain.fullName).toBe('');
    expect(domain.facultyId).toBeNull();
    expect(domain.isAuthorizedOrganizer).toBe(false);
    expect(domain.passwordHash).toBeNull();
    expect(domain.hasLocalPassword()).toBe(false);
    expect(domain.microsoftOid).toBe('oid-ms-123');
    expect(domain.microsoftTenantId).toBe('tenant-ms-456');
    expect(domain.lastLoginAt).toEqual(now);
  });
});

describe('Argon2PasswordHasher (Argon2id adapter)', () => {
  const hasher = new Argon2PasswordHasher();

  it('hashes with Argon2id using unique random salts and verifies matching plaintext', async () => {
    const plain = 'ClaveSegura-Ñandú-2026!';
    const firstHash = await hasher.hash(plain);
    const secondHash = await hasher.hash(plain);

    expect(firstHash.startsWith('$argon2id$')).toBe(true);
    expect(secondHash.startsWith('$argon2id$')).toBe(true);
    expect(firstHash).not.toBe(secondHash);
    expect(await hasher.verify(firstHash, plain)).toBe(true);
    expect(await hasher.verify(secondHash, plain)).toBe(true);
  });

  it('returns false for wrong passwords, empty input, and malformed/corrupted hashes', async () => {
    const hash = await hasher.hash('OriginalPassword123!');

    expect(await hasher.verify(hash, 'WrongPassword123!')).toBe(false);
    expect(await hasher.verify(hash, '')).toBe(false);
    expect(await hasher.verify('not-a-valid-argon2-hash', 'OriginalPassword123!')).toBe(false);
    expect(await hasher.verify('', 'OriginalPassword123!')).toBe(false);
    expect(await hasher.verify('$argon2id$v=19$m=65536,t=3,p=4$corrupted', 'OriginalPassword123!')).toBe(false);
  });
});

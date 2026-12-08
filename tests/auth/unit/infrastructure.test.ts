import { describe, expect, it } from 'vitest';
import { UserEntityMapper } from '../../../src/modules/auth/mappers/user-entity.mapper';

describe('UserEntityMapper (Domain <-> Prisma)', () => {
  const mapper = new UserEntityMapper();

  it('mapea correctamente entidad Prisma con profile a modelo de dominio', () => {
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

  it('mapea correctamente entidad Prisma de Microsoft sin contraseña ni profile', () => {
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

import { describe, expect, it } from 'vitest';
import { UserEntityMapper } from '../../../src/modules/auth/mappers/user-entity.mapper';

describe('UserEntityMapper (Domain <-> Prisma)', () => {
  const mapper = new UserEntityMapper();

  it('mapea correctamente entidad Prisma con profile a modelo de dominio', () => {
    // Arrange
    const entity = {
      id: 'uuid-1',
      email: 'test@mail.escuelaing.edu.co',
      passwordHash: 'hash',
      isEmailVerified: true,
      role: 'ESTUDIANTE' as const,
      isActive: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      passwordResetToken: null,
      passwordResetExpiresAt: null,
      emailVerificationToken: null,
      emailVerificationExpiresAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      profile: {
        userId: 'uuid-1',
        fullName: 'Test User',
        facultyId: 'fac-1',
        academicProgram: 'Ingeniería',
        interests: ['Tech'],
        avatarUrl: null,
        isAuthorizedOrganizer: true,
        habeasDataAcceptedAt: new Date(),
      },
    };

    // Act
    const domain = mapper.toDomain(entity);

    // Assert
    expect(domain.id).toBe('uuid-1');
    expect(domain.fullName).toBe('Test User');
    expect(domain.isAuthorizedOrganizer).toBe(true);
  });

  it('mapea correctamente entidad Prisma sin profile', () => {
    // Arrange
    const entity = {
      id: 'uuid-2',
      email: 'sinperfil@mail.escuelaing.edu.co',
      passwordHash: 'hash',
      isEmailVerified: false,
      role: 'ESTUDIANTE' as const,
      isActive: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      passwordResetToken: null,
      passwordResetExpiresAt: null,
      emailVerificationToken: null,
      emailVerificationExpiresAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      profile: null,
    };

    // Act
    const domain = mapper.toDomain(entity);

    // Assert
    expect(domain.fullName).toBe('');
    expect(domain.facultyId).toBeNull();
    expect(domain.isAuthorizedOrganizer).toBe(false);
  });
});

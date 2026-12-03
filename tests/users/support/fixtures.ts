import { User, UserProfile, type UserRole } from '../../../src/modules/auth';
import type {
  AuditLogPayload,
  IUserProfileRepository,
  PaginatedResult,
  UserQueryFilters,
} from '../../../src/modules/users/repositories/user-profile.repository';

export class MockPasswordHasher {
  async hash(password: string): Promise<string> {
    return `hashed_${password}`;
  }

  async verify(hash: string, plain: string): Promise<boolean> {
    return hash === `hashed_${plain}`;
  }
}

export function buildTestUser(overrides: Partial<User> = {}): User {
  const profile = new UserProfile({
    fullName: 'Usuario Prueba',
    facultyId: 'fac-sistemas',
    academicProgram: 'Ingeniería de Sistemas',
    interests: ['Desarrollo Web', 'Ciberseguridad'],
    avatarUrl: null,
    isAuthorizedOrganizer: false,
    habeasDataAcceptedAt: new Date(),
  });

  return new User({
    id: 'user-test-1',
    email: 'test.user@mail.escuelaing.edu.co',
    passwordHash: 'hashed_OldPassword123',
    role: 'ESTUDIANTE',
    isActive: true,
    isEmailVerified: true,
    profile,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });
}

export class InMemoryUserProfileRepository implements IUserProfileRepository {
  readonly users = new Map<string, User>();
  readonly auditLogs: AuditLogPayload[] = [];
  cancelledEventsCount = 0;
  cancelledRegistrationsCount = 0;

  async findById(id: string): Promise<User | null> {
    return this.users.get(id) ?? null;
  }

  async findPaginated(filters: UserQueryFilters): Promise<PaginatedResult<User>> {
    let all = [...this.users.values()];

    if (filters.role) {
      all = all.filter((u) => u.role === filters.role);
    }
    if (filters.isActive !== undefined) {
      all = all.filter((u) => u.isActive === filters.isActive);
    }
    if (filters.facultyId) {
      all = all.filter((u) => u.facultyId === filters.facultyId);
    }
    if (filters.q) {
      const q = filters.q.toLowerCase();
      all = all.filter(
        (u) => u.email.toLowerCase().includes(q) || u.fullName.toLowerCase().includes(q),
      );
    }

    const total = all.length;
    const items = all.slice((filters.page - 1) * filters.limit, filters.page * filters.limit);

    return {
      items,
      total,
      page: filters.page,
      limit: filters.limit,
      totalPages: Math.ceil(total / filters.limit) || 1,
    };
  }

  async updateProfile(
    userId: string,
    data: {
      fullName?: string;
      academicProgram?: string | null;
      semester?: number | null;
      interests?: string[];
      avatarUrl?: string | null;
      useMicrosoftPhoto?: boolean;
      emailReminders?: boolean;
    },
  ): Promise<User> {
    const existing = this.users.get(userId);
    if (!existing) throw new Error('Usuario no encontrado');

    const updatedProfile = new UserProfile({
      fullName: data.fullName ?? existing.fullName,
      facultyId: existing.facultyId,
      academicProgram:
        data.academicProgram !== undefined
          ? data.academicProgram
          : existing.profile?.academicProgram ?? null,
      semester: data.semester !== undefined ? data.semester : existing.profile?.semester ?? null,
      interests: data.interests ?? existing.profile?.interests ?? [],
      avatarUrl:
        data.avatarUrl !== undefined ? data.avatarUrl : existing.profile?.avatarUrl ?? null,
      useMicrosoftPhoto:
        data.useMicrosoftPhoto !== undefined
          ? data.useMicrosoftPhoto
          : existing.profile?.useMicrosoftPhoto ?? true,
      emailReminders:
        data.emailReminders !== undefined
          ? data.emailReminders
          : existing.profile?.emailReminders ?? true,
      isAuthorizedOrganizer: existing.isAuthorizedOrganizer,
      habeasDataAcceptedAt: existing.profile?.habeasDataAcceptedAt ?? new Date(),
      dataConsentVersion: existing.profile?.dataConsentVersion ?? null,
      dataConsentAt: existing.profile?.dataConsentAt ?? null,
    });

    const updated = new User({
      ...existing,
      profile: updatedProfile,
    });
    this.users.set(userId, updated);
    return updated;
  }

  async updateRole(userId: string, role: UserRole): Promise<User> {
    const existing = this.users.get(userId);
    if (!existing) throw new Error('Usuario no encontrado');
    const updated = new User({ ...existing, role });
    this.users.set(userId, updated);
    return updated;
  }

  async updateStatus(userId: string, isActive: boolean): Promise<User> {
    const existing = this.users.get(userId);
    if (!existing) throw new Error('Usuario no encontrado');
    const updated = new User({ ...existing, isActive });
    this.users.set(userId, updated);
    return updated;
  }

  async updateOrganizerStatus(userId: string, isAuthorized: boolean): Promise<User> {
    const existing = this.users.get(userId);
    if (!existing) throw new Error('Usuario no encontrado');
    const updatedProfile = new UserProfile({
      fullName: existing.fullName,
      facultyId: existing.facultyId,
      academicProgram: existing.profile?.academicProgram ?? null,
      semester: existing.profile?.semester ?? null,
      interests: existing.profile?.interests ?? [],
      avatarUrl: existing.profile?.avatarUrl ?? null,
      useMicrosoftPhoto: existing.profile?.useMicrosoftPhoto ?? true,
      emailReminders: existing.profile?.emailReminders ?? true,
      isAuthorizedOrganizer: isAuthorized,
      habeasDataAcceptedAt: existing.profile?.habeasDataAcceptedAt ?? new Date(),
      dataConsentVersion: existing.profile?.dataConsentVersion ?? null,
      dataConsentAt: existing.profile?.dataConsentAt ?? null,
    });
    const updated = new User({ ...existing, profile: updatedProfile });
    this.users.set(userId, updated);
    return updated;
  }

  async updatePassword(userId: string, newPasswordHash: string): Promise<void> {
    const existing = this.users.get(userId);
    if (existing) {
      this.users.set(userId, new User({ ...existing, passwordHash: newPasswordHash }));
    }
  }

  async anonymizeUserData(userId: string): Promise<void> {
    const existing = this.users.get(userId);
    if (existing) {
      const anonymizedProfile = new UserProfile({
        fullName: 'Usuario Anonimizado',
        facultyId: null,
        academicProgram: null,
        semester: null,
        interests: [],
        avatarUrl: null,
        useMicrosoftPhoto: false,
        emailReminders: false,
        isAuthorizedOrganizer: false,
        habeasDataAcceptedAt: existing.profile?.habeasDataAcceptedAt ?? new Date(),
        dataConsentVersion: existing.profile?.dataConsentVersion ?? null,
        dataConsentAt: existing.profile?.dataConsentAt ?? null,
      });
      this.users.set(
        userId,
        new User({
          ...existing,
          email: `anonymized_${userId}@mail.escuelaing.edu.co`,
          passwordHash: null,
          microsoftOid: null,
          microsoftTenantId: null,
          isActive: false,
          profile: anonymizedProfile,
        }),
      );
    }
  }

  async cleanupSuspendedUserActivities(
    _userId: string,
  ): Promise<{ cancelledEvents: number; cancelledRegistrations: number }> {
    this.cancelledEventsCount = 2;
    this.cancelledRegistrationsCount = 3;
    return { cancelledEvents: 2, cancelledRegistrations: 3 };
  }

  async logAudit(entry: AuditLogPayload): Promise<void> {
    this.auditLogs.push(entry);
  }
}

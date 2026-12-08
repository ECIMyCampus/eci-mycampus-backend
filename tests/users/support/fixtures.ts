import { ConflictException, ResourceNotFoundException } from '../../../src/shared/errors/app.exception';
import {
  computeIsAuthorizedOrganizer,
  mapLegacyRoleToAuthz,
  normalizeCapabilities,
  type ActorSessionState,
  type UserCapability,
} from '../../../src/shared/security/identity';
import { User, UserProfile, type UserRole } from '../../../src/modules/auth';
import type {
  AuditLogPayload,
  IUserProfileRepository,
  PaginatedResult,
  UpdatePermissionsParams,
  UpdatePermissionsResult,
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

export function buildTestUser(overrides: Partial<ConstructorParameters<typeof User>[0]> = {}): User {
  const profile =
    overrides.profile !== undefined
      ? overrides.profile
      : new UserProfile({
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
    ...overrides,
    profile,
    createdAt: overrides.createdAt ?? new Date(),
    updatedAt: overrides.updatedAt ?? new Date(),
  });
}

export class InMemoryUserProfileRepository implements IUserProfileRepository {
  readonly users = new Map<string, User>();
  readonly auditLogs: AuditLogPayload[] = [];
  cancelledEventsCount = 0;
  cancelledRegistrationsCount = 0;
  private governanceQueue: Promise<void> = Promise.resolve();

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.governanceQueue.then(fn, fn);
    this.governanceQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private countActiveAdmins(): number {
    let count = 0;
    for (const candidate of this.users.values()) {
      if (candidate.isActive && candidate.hasCapability('ADMINISTRADOR')) {
        count += 1;
      }
    }
    return count;
  }

  async findSessionStateById(id: string): Promise<ActorSessionState | null> {
    const user = this.users.get(id);
    if (!user) return null;
    return {
      id: user.id ?? id,
      isActive: user.isActive,
      tokenVersion: user.tokenVersion,
      affiliation: user.affiliation,
      permissions: [...user.capabilities],
    };
  }

  async findById(id: string): Promise<User | null> {
    return this.users.get(id) ?? null;
  }

  async findPaginated(filters: UserQueryFilters): Promise<PaginatedResult<User>> {
    let all = [...this.users.values()];

    if (filters.role) {
      all = all.filter((u) => u.role === filters.role);
    }
    if (filters.permission) {
      all = all.filter((u) => u.hasCapability(filters.permission!));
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

  private applyCapabilityChange(existing: User, nextPermissions: UserCapability[]): {
    updated: User;
    sessionsRevoked: boolean;
    added: UserCapability[];
    removed: UserCapability[];
    previous: UserCapability[];
  } {
    const previous = normalizeCapabilities(existing.capabilities);
    const next = normalizeCapabilities(nextPermissions);
    const added = next.filter((cap) => !previous.includes(cap));
    const removed = previous.filter((cap) => !next.includes(cap));
    const sessionsRevoked = removed.includes('APROBADOR') || removed.includes('ADMINISTRADOR');

    const updatedProfile = existing.profile
      ? new UserProfile({
          ...existing.profile,
          isAuthorizedOrganizer: computeIsAuthorizedOrganizer(next),
        })
      : null;

    const updated = new User({
      ...existing,
      affiliation: existing.affiliation,
      capabilities: next,
      tokenVersion: sessionsRevoked ? existing.tokenVersion + 1 : existing.tokenVersion,
      profile: updatedProfile,
      updatedAt: new Date(),
    });
    this.users.set(existing.id!, updated);
    return { updated, sessionsRevoked, added, removed, previous };
  }

  async updatePermissions(params: UpdatePermissionsParams): Promise<UpdatePermissionsResult> {
    return this.runSerialized(async () => {
      const existing = this.users.get(params.userId);
      if (!existing) {
        throw new ResourceNotFoundException('Persona no encontrada.');
      }
      if (!existing.isActive) {
        throw new ConflictException('No se pueden modificar los permisos de una cuenta desactivada o anonimizada.');
      }

      const previous = normalizeCapabilities(existing.capabilities);
      const next = normalizeCapabilities(params.permissions);
      const removesAdmin = previous.includes('ADMINISTRADOR') && !next.includes('ADMINISTRADOR');
      if (removesAdmin) {
        if (params.actorId === params.userId) {
          throw new ConflictException('No puedes revocar tu propia capacidad de ADMINISTRADOR.');
        }
        if (this.countActiveAdmins() <= 1) {
          throw new ConflictException('Debe existir al menos una cuenta con la capacidad ADMINISTRADOR activa.');
        }
      }

      const applied = this.applyCapabilityChange(existing, next);
      this.auditLogs.push({
        actorId: params.actorId,
        action: 'USER_PERMISSIONS_UPDATED',
        targetEntity: 'User',
        targetId: params.userId,
        payload: {
          previousPermissions: applied.previous,
          permissions: applied.updated.capabilities,
          added: applied.added,
          removed: applied.removed,
          sessionsRevoked: applied.sessionsRevoked,
        },
        ipAddress: params.ipAddress,
      });

      return { user: applied.updated, sessionsRevoked: applied.sessionsRevoked };
    });
  }

  async updateRole(userId: string, role: UserRole, actorId?: string): Promise<User> {
    return this.runSerialized(async () => {
      const existing = this.users.get(userId);
      if (!existing) throw new ResourceNotFoundException('Usuario no encontrado.');
      const mapped = mapLegacyRoleToAuthz(role, existing.email, existing.profile?.isAuthorizedOrganizer ?? false);
      const removesAdmin = existing.hasCapability('ADMINISTRADOR') && !mapped.capabilities.includes('ADMINISTRADOR');
      if (removesAdmin) {
        if (actorId && actorId === userId) {
          throw new ConflictException('No puedes revocar tu propia capacidad de ADMINISTRADOR.');
        }
        if (this.countActiveAdmins() <= 1) {
          throw new ConflictException('Debe existir al menos una cuenta con la capacidad ADMINISTRADOR activa.');
        }
      }
      return this.applyCapabilityChange(existing, mapped.capabilities).updated;
    });
  }

  async updateStatus(userId: string, isActive: boolean, actorId?: string): Promise<User> {
    return this.runSerialized(async () => {
      const existing = this.users.get(userId);
      if (!existing) throw new ResourceNotFoundException('Usuario no encontrado.');
      if (!isActive) {
        if (actorId && actorId === userId) {
          throw new ConflictException('No puedes desactivar tu propia cuenta.');
        }
        if (existing.isActive && existing.hasCapability('ADMINISTRADOR') && this.countActiveAdmins() <= 1) {
          throw new ConflictException('No puedes desactivar al último administrador activo.');
        }
      }
      const updated = new User({
        ...existing,
        affiliation: existing.affiliation,
        capabilities: [...existing.capabilities],
        isActive,
        tokenVersion: isActive ? existing.tokenVersion : existing.tokenVersion + 1,
        updatedAt: new Date(),
      });
      this.users.set(userId, updated);
      return updated;
    });
  }

  async updateOrganizerStatus(userId: string, isAuthorized: boolean): Promise<User> {
    const existing = this.users.get(userId);
    if (!existing) throw new ResourceNotFoundException('Usuario no encontrado.');
    const current = normalizeCapabilities(existing.capabilities);
    const next: UserCapability[] = isAuthorized
      ? normalizeCapabilities([...current, 'PUBLICADOR'])
      : current.filter((cap) => cap !== 'PUBLICADOR');
    return this.applyCapabilityChange(existing, next).updated;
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
          affiliation: 'ESTUDIANTE',
          capabilities: [],
          tokenVersion: existing.tokenVersion + 1,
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

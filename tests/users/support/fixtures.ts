import {
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';
import {
  computeIsAuthorizedOrganizer,
  mapLegacyRoleToAuthz,
  normalizeCapabilities,
  type ActorSessionState,
  type UserCapability,
} from '../../../src/shared/security/identity';
import { User, UserProfile, type UserRole } from '../../../src/modules/auth';
import {
  sanitizeAuditTicketReference,
  scrubOutboxRecordForAnonymization,
} from '../../../src/modules/users/models/domain/arco-privacy';
import type {
  AdminDataExportTxParams,
  AnonymizeUserParams,
  AnonymizeUserResult,
  AuditLogPayload,
  IUserProfileRepository,
  PaginatedResult,
  PendingMediaBlobCleanup,
  PersonalDataExportRecord,
  SelfDataExportTxParams,
  UpdatePermissionsParams,
  UpdatePermissionsResult,
  UpdateProfileAvatarResult,
  UpdateStatusParams,
  UpdateStatusResult,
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

export interface InMemoryEventFixture {
  id: string;
  title: string;
  organizerId: string;
  organizerName: string;
  status: 'BORRADOR' | 'PENDIENTE_APROBACION' | 'PUBLICADO' | 'RECHAZADO' | 'CANCELADO' | 'ARCHIVADO';
  startTime: Date;
  endTime: Date;
  maxCapacity: number | null;
  availableCapacity: number | null;
  cancellationReason?: string | null;
  rejectionReason?: string | null;
}

export interface InMemoryRegistrationFixture {
  id: string;
  eventId: string;
  userId: string;
  status: 'CONFIRMADA' | 'CANCELADA' | 'ASISTIO';
  registeredAt: Date;
  cancelledAt: Date | null;
}

export interface InMemoryFavoriteFixture {
  id: string;
  eventId: string;
  userId: string;
  createdAt: Date;
}

export interface InMemoryQuestionFixture {
  id: string;
  eventId: string;
  userId: string;
  authorName: string;
  question: string;
  answer: string | null;
  answeredAt: Date | null;
  isPublic: boolean;
  createdAt: Date;
}

export interface InMemoryReportFixture {
  id: string;
  eventId: string;
  reporterUserId: string;
  reason: string;
  description: string | null;
  status: 'RECIBIDO' | 'EN_REVISION' | 'RESUELTO' | 'DESESTIMADO';
  resolutionNotes: string | null;
  createdAt: Date;
  reviewedAt: Date | null;
}

export interface InMemoryNotificationFixture {
  id: string;
  userId: string;
  title: string;
  message: string;
  type: string;
  isRead: boolean;
  readAt: Date | null;
  linkUrl: string | null;
  createdAt: Date;
}

export interface InMemoryOutboxFixture {
  id: string;
  recipientId: string;
  destination: string | null;
  subject: string;
  content: string;
  payload: Record<string, unknown>;
  status: 'PENDIENTE' | 'EN_PROCESO' | 'ENVIADO' | 'FALLIDO';
  lastError: string | null;
}

export class InMemoryUserProfileRepository implements IUserProfileRepository {
  readonly users = new Map<string, User>();
  readonly auditLogs: AuditLogPayload[] = [];
  readonly events = new Map<string, InMemoryEventFixture>();
  readonly registrations: InMemoryRegistrationFixture[] = [];
  readonly favorites: InMemoryFavoriteFixture[] = [];
  readonly questions: InMemoryQuestionFixture[] = [];
  readonly reports: InMemoryReportFixture[] = [];
  readonly notifications: InMemoryNotificationFixture[] = [];
  readonly outboxMessages: InMemoryOutboxFixture[] = [];
  readonly revokedTokenUserIds: string[] = [];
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
    if (!existing) throw new Error('User not found');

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

  private assertActiveAdminActorIfPresent(actorId: string): void {
    const actorEntity = this.users.get(actorId);
    if (actorEntity && (!actorEntity.isActive || !actorEntity.hasCapability('ADMINISTRADOR'))) {
      throw new ForbiddenException('Solo los administradores pueden hacer esto.', 'ACCESS_DENIED');
    }
  }

  async updatePermissions(params: UpdatePermissionsParams): Promise<UpdatePermissionsResult> {
    return this.runSerialized(async () => {
      const existing = this.users.get(params.userId);
      if (!existing) {
        throw new ResourceNotFoundException('Persona no encontrada.');
      }
      if (!existing.isActive || this.isAnonymizedUser(existing)) {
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

      this.assertActiveAdminActorIfPresent(params.actorId);

      const applied = this.applyCapabilityChange(existing, next);
      await this.logAudit({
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

  async updateRole(userId: string, role: UserRole, actorId: string): Promise<User> {
    return this.runSerialized(async () => {
      const existing = this.users.get(userId);
      if (!existing) throw new ResourceNotFoundException('Usuario no encontrado.');
      if (this.isAnonymizedUser(existing)) {
        throw new ConflictException('No se pueden modificar los permisos de una cuenta anonimizada.');
      }
      const mapped = mapLegacyRoleToAuthz(role, existing.email, existing.profile?.isAuthorizedOrganizer ?? false);
      const removesAdmin = existing.hasCapability('ADMINISTRADOR') && !mapped.capabilities.includes('ADMINISTRADOR');
      if (removesAdmin) {
        if (actorId === userId) {
          throw new ConflictException('No puedes revocar tu propia capacidad de ADMINISTRADOR.');
        }
        if (this.countActiveAdmins() <= 1) {
          throw new ConflictException('Debe existir al menos una cuenta con la capacidad ADMINISTRADOR activa.');
        }
      }
      this.assertActiveAdminActorIfPresent(actorId);
      return this.applyCapabilityChange(existing, mapped.capabilities).updated;
    });
  }

  async updateStatus(params: UpdateStatusParams): Promise<UpdateStatusResult> {
    return this.runSerialized(async () => {
      const existing = this.users.get(params.userId);
      if (!existing) throw new ResourceNotFoundException('Usuario no encontrado.');
      if (this.isAnonymizedUser(existing)) {
        throw new ConflictException('No se puede modificar el estado de una cuenta anonimizada.');
      }
      if (!params.isActive) {
        if (params.actorId === params.userId) {
          throw new ConflictException('No puedes desactivar tu propia cuenta.');
        }
        if (existing.isActive && existing.hasCapability('ADMINISTRADOR') && this.countActiveAdmins() <= 1) {
          throw new ConflictException('No puedes desactivar al último administrador activo.');
        }
      }
      this.assertActiveAdminActorIfPresent(params.actorId);
      const now = new Date();
      const shouldCascadeDeactivation = existing.isActive && !params.isActive;
      const updated = new User({
        ...existing,
        affiliation: existing.affiliation,
        capabilities: [...existing.capabilities],
        isActive: params.isActive,
        tokenVersion: shouldCascadeDeactivation ? existing.tokenVersion + 1 : existing.tokenVersion,
        updatedAt: now,
      });
      this.users.set(params.userId, updated);

      let cancelledPendingEvents = 0;
      let revertedPublishedEvents = 0;
      let cancelledRegistrations = 0;
      let priorityAlertsCreated = 0;
      const revertedEventsDetail: Array<{ id: string; title: string }> = [];
      let alertRecipients: Array<{ id: string; email: string }> = [];

      if (shouldCascadeDeactivation) {
        this.revokedTokenUserIds.push(params.userId);
        const reasonText = params.reason?.trim() || 'Desactivación administrativa de la cuenta.';
        const revertedEvents: InMemoryEventFixture[] = [];

        for (const evt of this.events.values()) {
          if (evt.organizerId !== params.userId) continue;
          if (evt.status === 'PENDIENTE_APROBACION') {
            evt.status = 'CANCELADO';
            evt.cancellationReason = `Cuenta del organizador desactivada: ${reasonText}`;
            cancelledPendingEvents += 1;
          } else if (evt.status === 'PUBLICADO' && evt.startTime > now) {
            evt.status = 'PENDIENTE_APROBACION';
            revertedPublishedEvents += 1;
            revertedEvents.push(evt);
            revertedEventsDetail.push({ id: evt.id, title: evt.title });
          }
        }

        if (revertedEvents.length > 0) {
          const recipients = [...this.users.values()].filter(
            (u) =>
              u.id !== params.userId &&
              u.isActive &&
              !this.isAnonymizedUser(u) &&
              (u.hasCapability('APROBADOR') || u.hasCapability('ADMINISTRADOR')),
          );
          alertRecipients = recipients.map((r) => ({ id: r.id!, email: r.email }));
          for (const evt of revertedEvents) {
            const title = `[ALERTA PRIORITARIA] Organizador desactivado: ${evt.title}`;
            const message = `El evento "${evt.title}" regresó a PENDIENTE_APROBACION por desactivación de su organizador y requiere reasignación o cierre.`;
            const linkUrl = `/events/${evt.id}`;
            for (const recipient of recipients) {
              this.notifications.push({
                id: `notif-${this.notifications.length + 1}`,
                userId: recipient.id!,
                title,
                message,
                type: 'ALERTA_PRIORITARIA',
                isRead: false,
                readAt: null,
                linkUrl,
                createdAt: now,
              });
              this.outboxMessages.push({
                id: `outbox-${this.outboxMessages.length + 1}`,
                recipientId: recipient.id!,
                destination: recipient.email,
                subject: title,
                content: message,
                payload: { type: 'ALERTA_PRIORITARIA', eventId: evt.id, linkUrl },
                status: 'PENDIENTE',
                lastError: null,
              });
              priorityAlertsCreated += 1;
            }
          }
        }

        for (const reg of this.registrations) {
          if (reg.userId !== params.userId || reg.status !== 'CONFIRMADA') continue;
          const evt = this.events.get(reg.eventId);
          if (!evt || evt.startTime <= now) continue;
          reg.status = 'CANCELADA';
          reg.cancelledAt = now;
          cancelledRegistrations += 1;
          if (
            (evt.status === 'PUBLICADO' || evt.status === 'PENDIENTE_APROBACION') &&
            evt.maxCapacity !== null &&
            evt.availableCapacity !== null &&
            evt.availableCapacity < evt.maxCapacity
          ) {
            evt.availableCapacity = Math.min(evt.maxCapacity, evt.availableCapacity + 1);
          }
        }

        this.cancelledEventsCount = cancelledPendingEvents;
        this.cancelledRegistrationsCount = cancelledRegistrations;
      }

      this.auditLogs.push({
        actorId: params.actorId,
        action: params.isActive ? 'ADMIN_USER_ACTIVATED' : 'ADMIN_USER_SUSPENDED',
        targetEntity: 'User',
        targetId: params.userId,
        payload: {
          isActive: params.isActive,
          ...(params.reason ? { reason: params.reason } : {}),
          ...(!params.isActive
            ? {
                cancelledEvents: cancelledPendingEvents,
                revertedEvents: revertedPublishedEvents,
                cancelledRegistrations,
                priorityAlertsCreated,
              }
            : {}),
        },
        ipAddress: params.ipAddress,
      });

      return {
        user: updated,
        cancelledPendingEvents,
        revertedPublishedEvents,
        cancelledRegistrations,
        priorityAlertsCreated,
        revertedEventsDetail,
        alertRecipients,
      };
    });
  }

  async updateOrganizerStatus(userId: string, isAuthorized: boolean, actorId: string): Promise<User> {
    return this.runSerialized(async () => {
      const existing = this.users.get(userId);
      if (!existing) throw new ResourceNotFoundException('Usuario no encontrado.');
      if (this.isAnonymizedUser(existing)) {
        throw new ConflictException('No se pueden modificar los permisos de una cuenta anonimizada.');
      }
      this.assertActiveAdminActorIfPresent(actorId);
      const current = normalizeCapabilities(existing.capabilities);
      const next: UserCapability[] = isAuthorized
        ? normalizeCapabilities([...current, 'PUBLICADOR'])
        : current.filter((cap) => cap !== 'PUBLICADOR');
      return this.applyCapabilityChange(existing, next).updated;
    });
  }

  async updatePassword(userId: string, newPasswordHash: string): Promise<void> {
    const existing = this.users.get(userId);
    if (existing) {
      this.users.set(userId, new User({ ...existing, passwordHash: newPasswordHash }));
    }
  }

  private isAnonymizedUser(user: User): boolean {
    if (user.email === `anonymized_${user.id}@anonymized.invalid`) {
      return true;
    }
    return !user.isActive && user.email.startsWith('anonymized_') && user.fullName === 'Usuario Anonimizado';
  }

  async exportSelfPersonalData<T>(params: SelfDataExportTxParams<T>): Promise<T> {
    const user = this.users.get(params.userId);
    if (!user) {
      throw new ResourceNotFoundException('Usuario no encontrado.');
    }

    const exported = params.buildExport(user);

    await this.logAudit({
      actorId: params.userId,
      action: 'DATA_EXPORT_SELF_DEPRECATED',
      targetEntity: 'User',
      targetId: params.userId,
      payload: { selfServiceDeprecated: true },
      ipAddress: params.ipAddress,
    });

    return exported;
  }

  async exportAdminPersonalData<T>(params: AdminDataExportTxParams<T>): Promise<T> {
    this.assertActiveAdminActorIfPresent(params.actorId);
    const user = this.users.get(params.targetUserId);
    if (!user) {
      throw new ResourceNotFoundException('Persona no encontrada.');
    }

    const eventTitleOf = (eventId: string) => this.events.get(eventId)?.title ?? 'Evento ECI';
    const eventStartOf = (eventId: string) => this.events.get(eventId)?.startTime ?? new Date();

    const record: PersonalDataExportRecord = {
      user,
      registrations: this.registrations
        .filter((r) => r.userId === params.targetUserId)
        .map((r) => ({
          id: r.id,
          eventId: r.eventId,
          eventTitle: eventTitleOf(r.eventId),
          status: r.status,
          registeredAt: r.registeredAt,
          cancelledAt: r.cancelledAt,
          eventStartTime: eventStartOf(r.eventId),
        })),
      favorites: this.favorites
        .filter((f) => f.userId === params.targetUserId)
        .map((f) => ({
          id: f.id,
          eventId: f.eventId,
          eventTitle: eventTitleOf(f.eventId),
          createdAt: f.createdAt,
        })),
      questions: this.questions
        .filter((q) => q.userId === params.targetUserId)
        .map((q) => ({
          id: q.id,
          eventId: q.eventId,
          eventTitle: eventTitleOf(q.eventId),
          question: q.question,
          answer: q.answer,
          answeredAt: q.answeredAt,
          isPublic: q.isPublic,
          createdAt: q.createdAt,
        })),
      reportsCreated: this.reports
        .filter((rep) => rep.reporterUserId === params.targetUserId)
        .map((rep) => ({
          id: rep.id,
          eventId: rep.eventId,
          eventTitle: eventTitleOf(rep.eventId),
          reason: rep.reason,
          description: rep.description,
          status: rep.status,
          createdAt: rep.createdAt,
          reviewedAt: rep.reviewedAt,
        })),
      notifications:
        params.notificationsOverride ??
        this.notifications
          .filter((n) => n.userId === params.targetUserId)
          .map((n) => ({
            id: n.id,
            title: n.title,
            message: n.message,
            type: n.type,
            isRead: n.isRead,
            readAt: n.readAt,
            linkUrl: n.linkUrl,
            createdAt: n.createdAt,
          })),
    };

    const exported = params.buildExport(record);

    const safeTicketReference = sanitizeAuditTicketReference(params.ticketReference);
    await this.logAudit({
      actorId: params.actorId,
      action: 'DATA_EXPORT_ADMIN',
      targetEntity: 'User',
      targetId: params.targetUserId,
      payload: safeTicketReference ? { ticketReference: safeTicketReference } : {},
      ipAddress: params.ipAddress,
    });

    return exported;
  }

  async anonymizeUserByAdmin(params: AnonymizeUserParams): Promise<AnonymizeUserResult> {
    return this.runSerialized(async () => {
      const target = this.users.get(params.targetUserId);
      if (!target) {
        throw new ResourceNotFoundException('Persona no encontrada.');
      }
      if (this.isAnonymizedUser(target)) {
        throw new ConflictException('La cuenta ya fue anonimizada previamente.');
      }
      if (params.actorId === params.targetUserId) {
        throw new ConflictException('No puedes anonimizar tu propia cuenta.');
      }
      if (target.isActive && target.hasCapability('ADMINISTRADOR') && this.countActiveAdmins() <= 1) {
        throw new ConflictException('No puedes dejar el sistema sin administradores activos.');
      }

      this.assertActiveAdminActorIfPresent(params.actorId);

      const now = new Date();
      const futureActiveEvents = [...this.events.values()].filter(
        (ev) =>
          ev.organizerId === params.targetUserId &&
          ev.endTime > now &&
          (ev.status === 'PUBLICADO' || ev.status === 'PENDIENTE_APROBACION'),
      );

      let substitute: User | undefined;
      if (params.transferOrganizerToId !== undefined) {
        if (params.transferOrganizerToId === params.targetUserId) {
          throw new ConflictException('El organizador sustituto debe ser distinto al titular a anonimizar.');
        }
        substitute = this.users.get(params.transferOrganizerToId);
        if (!substitute) {
          throw new ResourceNotFoundException('Persona no encontrada.');
        }
        if (!substitute.isActive || this.isAnonymizedUser(substitute)) {
          throw new ConflictException('El organizador sustituto debe ser una cuenta activa y no anonimizada.');
        }
        if (!substitute.hasCapability('PUBLICADOR') && !substitute.hasCapability('ADMINISTRADOR')) {
          throw new ConflictException(
            'El organizador sustituto debe contar con capacidad PUBLICADOR o ADMINISTRADOR.',
          );
        }
      } else if (futureActiveEvents.length > 0) {
        throw new ConflictException('Primero cancela o especifica transferOrganizerToId para los eventos futuros.');
      }

      this.revokedTokenUserIds.push(params.targetUserId);
      const anonymizedProfile = target.profile
        ? new UserProfile({
            fullName: 'Usuario Anonimizado',
            facultyId: null,
            academicProgram: null,
            semester: null,
            interests: [],
            avatarUrl: null,
            useMicrosoftPhoto: false,
            emailReminders: false,
            isAuthorizedOrganizer: false,
            habeasDataAcceptedAt: target.profile.habeasDataAcceptedAt,
            dataConsentVersion: target.profile.dataConsentVersion,
            dataConsentAt: target.profile.dataConsentAt,
          })
        : null;

      this.users.set(
        params.targetUserId,
        new User({
          ...target,
          email: `anonymized_${params.targetUserId}@anonymized.invalid`,
          passwordHash: null,
          microsoftOid: null,
          microsoftTenantId: null,
          lastLoginAt: null,
          isEmailVerified: false,
          affiliation: 'ESTUDIANTE',
          capabilities: [],
          tokenVersion: target.tokenVersion + 1,
          isActive: false,
          failedLoginAttempts: 0,
          lockedUntil: null,
          passwordResetToken: null,
          passwordResetExpiresAt: null,
          emailVerificationToken: null,
          emailVerificationExpiresAt: null,
          profile: anonymizedProfile,
          updatedAt: now,
        }),
      );

      let canceledRegistrationsCount = 0;
      for (const reg of this.registrations) {
        const event = this.events.get(reg.eventId);
        if (reg.userId === params.targetUserId && reg.status === 'CONFIRMADA' && event && event.startTime > now) {
          reg.status = 'CANCELADA';
          reg.cancelledAt = now;
          canceledRegistrationsCount += 1;
          if (
            (event.status === 'PUBLICADO' || event.status === 'PENDIENTE_APROBACION') &&
            event.maxCapacity !== null &&
            event.availableCapacity !== null &&
            event.availableCapacity < event.maxCapacity
          ) {
            event.availableCapacity = Math.min(event.maxCapacity, event.availableCapacity + 1);
          }
        }
      }

      const transferredIds = new Set(futureActiveEvents.map((e) => e.id));
      let handledEventsCount = 0;
      if (substitute && futureActiveEvents.length > 0) {
        const substituteName = substitute.fullName.trim() || 'Organizador Institucional';
        for (const ev of futureActiveEvents) {
          ev.organizerId = substitute.id!;
          ev.organizerName = substituteName;
          handledEventsCount += 1;
        }
      }
      for (const ev of this.events.values()) {
        if (ev.organizerId === params.targetUserId && !transferredIds.has(ev.id)) {
          ev.organizerName = 'Usuario Anonimizado';
        }
      }

      for (let i = this.favorites.length - 1; i >= 0; i--) {
        if (this.favorites[i].userId === params.targetUserId) {
          this.favorites.splice(i, 1);
        }
      }
      for (const q of this.questions) {
        if (q.userId === params.targetUserId) {
          q.authorName = 'Usuario Anonimizado';
        }
      }
      for (let i = this.notifications.length - 1; i >= 0; i--) {
        if (this.notifications[i].userId === params.targetUserId) {
          this.notifications.splice(i, 1);
        }
      }
      const identityMatchers = {
        email: target.email,
        fullName: target.profile?.fullName ?? null,
        verificationToken: target.emailVerificationToken,
        passwordResetToken: target.passwordResetToken,
        microsoftOid: target.microsoftOid,
      };
      for (const msg of this.outboxMessages) {
        if (msg.recipientId === params.targetUserId) {
          const scrubbed = scrubOutboxRecordForAnonymization(msg, identityMatchers);
          msg.status = scrubbed.status;
          msg.destination = null;
          msg.subject = scrubbed.subject;
          msg.content = scrubbed.content;
          msg.payload = scrubbed.payload as Record<string, unknown>;
          msg.lastError = scrubbed.lastError;
        }
      }

      const safeRequestReference = sanitizeAuditTicketReference(params.requestReference) ?? params.requestReference;
      this.auditLogs.push({
        actorId: params.actorId,
        action: 'USER_ANONYMIZED',
        targetEntity: 'User',
        targetId: params.targetUserId,
        payload: {
          requestReference: safeRequestReference,
          reasonProvided: true,
          reasonLength: params.reason.length,
          canceledRegistrationsCount,
          handledEventsCount,
          ...(params.transferOrganizerToId ? { transferOrganizerToId: params.transferOrganizerToId } : {}),
        },
        ipAddress: params.ipAddress,
      });

      return {
        anonymizedUserId: params.targetUserId,
        anonymizedAt: now,
        canceledRegistrationsCount,
        handledEventsCount,
        previousAvatarUrl: target.profile?.avatarUrl ?? null,
        identityMatchers,
      };
    });
  }

  async logAudit(entry: AuditLogPayload): Promise<void> {
    this.auditLogs.push(entry);
  }

  async updateProfileAvatar(
    userId: string,
    data: { avatarUrl: string | null; useMicrosoftPhoto?: boolean },
  ): Promise<UpdateProfileAvatarResult> {
    return this.runSerialized(async () => {
      const existing = this.users.get(userId);
      if (!existing) throw new ResourceNotFoundException('Usuario no encontrado.');
      if (!existing.isActive) throw new ForbiddenException('La cuenta de usuario se encuentra inactiva.');

      const previousAvatarUrl = existing.profile?.avatarUrl ?? null;
      const updated = await this.updateProfile(userId, {
        avatarUrl: data.avatarUrl,
        ...(data.useMicrosoftPhoto !== undefined ? { useMicrosoftPhoto: data.useMicrosoftPhoto } : {}),
      });
      return { user: updated, previousAvatarUrl };
    });
  }

  async findPendingMediaBlobCleanups(limit = 20): Promise<PendingMediaBlobCleanup[]> {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const completedTargets = new Set<string>();
    const pendingByTarget = new Map<string, PendingMediaBlobCleanup>();

    for (const log of this.auditLogs) {
      if (log.targetEntity !== 'MediaBlob') continue;
      if (log.action === 'MEDIA_BLOB_CLEANUP_COMPLETED') {
        completedTargets.add(log.targetId);
        pendingByTarget.delete(log.targetId);
        continue;
      }
      if (log.action === 'MEDIA_BLOB_CLEANUP_PENDING' && !completedTargets.has(log.targetId)) {
        const payload = (log.payload ?? {}) as Record<string, unknown>;
        const container = payload.container;
        const objectKey = payload.objectKey;
        if ((container === 'posters' || container === 'avatars') && typeof objectKey === 'string') {
          pendingByTarget.set(log.targetId, {
            targetId: log.targetId,
            container,
            objectKey,
            sourceOperation: typeof payload.sourceOperation === 'string' ? payload.sourceOperation : 'unknown',
            createdAt: new Date(),
          });
        }
      }
    }

    return [...pendingByTarget.values()].slice(0, safeLimit);
  }
}

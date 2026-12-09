import type { Prisma, PrismaClient } from '@prisma/client';
import {
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import {
  computeIsAuthorizedOrganizer,
  mapLegacyRoleToAuthz,
  normalizeCapabilities,
  projectCompatibilityRole,
  type UserAffiliation,
  type UserCapability,
  type UserRole,
} from '../../../../shared/security/identity';
import { User, UserProfile } from '../../../auth';
import type {
  AnonymizeUserParams,
  AnonymizeUserResult,
  AuditLogPayload,
  IUserProfileRepository,
  PaginatedResult,
  PersonalDataExportRecord,
  UpdatePermissionsParams,
  UpdatePermissionsResult,
  UserQueryFilters,
} from '../user-profile.repository';

const USER_RELATIONS_INCLUDE = {
  profile: true,
  capabilities: {
    select: { capability: true },
  },
} as const;

const ADMIN_GOVERNANCE_LOCK_KEY = 'eci_mycampus_admin_governance';

interface PersistedUserEntity {
  id: string;
  email: string;
  passwordHash: string | null;
  microsoftOid: string | null;
  microsoftTenantId: string | null;
  lastLoginAt: Date | null;
  isEmailVerified: boolean;
  role: UserRole;
  affiliation: UserAffiliation;
  tokenVersion: number;
  isActive: boolean;
  failedLoginAttempts: number;
  lockedUntil: Date | null;
  passwordResetToken: string | null;
  passwordResetExpiresAt: Date | null;
  emailVerificationToken: string | null;
  emailVerificationExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  capabilities: { capability: UserCapability }[];
  profile: {
    userId: string;
    fullName: string;
    facultyId: string | null;
    academicProgram: string | null;
    semester: number | null;
    interests: string[];
    avatarUrl: string | null;
    useMicrosoftPhoto: boolean;
    emailReminders: boolean;
    isAuthorizedOrganizer: boolean;
    habeasDataAcceptedAt: Date;
    dataConsentVersion: string | null;
    dataConsentAt: Date | null;
  } | null;
}

export class PrismaUserProfileRepository implements IUserProfileRepository {
  constructor(private readonly prisma: PrismaClient) {}

  private toDomain(entity: PersistedUserEntity): User {
    const capabilities = normalizeCapabilities(entity.capabilities.map((c) => c.capability));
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

  private async acquireGovernanceLock(tx: Prisma.TransactionClient): Promise<void> {
    // Transaction-scoped advisory lock works safely behind PgBouncer transaction pooling.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ADMIN_GOVERNANCE_LOCK_KEY}))`;
  }

  private async countActiveAdmins(tx: Prisma.TransactionClient): Promise<number> {
    return tx.userCapability.count({
      where: {
        capability: 'ADMINISTRADOR',
        user: { isActive: true },
      },
    });
  }

  private async assertAdminInvariantsForRemoval(
    tx: Prisma.TransactionClient,
    targetUserId: string,
    hadAdminCapability: boolean,
    actorId?: string,
    selfMessage = 'No puedes dejar el sistema sin administradores activos ni auto-revocarte.',
  ): Promise<void> {
    if (!hadAdminCapability) return;
    if (actorId && actorId === targetUserId) {
      throw new ConflictException(selfMessage);
    }
    const activeAdmins = await this.countActiveAdmins(tx);
    if (activeAdmins <= 1) {
      throw new ConflictException('No puedes dejar el sistema sin administradores activos.');
    }
  }

  private async applyCapabilitySet(
    tx: Prisma.TransactionClient,
    target: PersistedUserEntity,
    nextPermissions: UserCapability[],
    grantedBy?: string,
  ): Promise<{ user: User; sessionsRevoked: boolean; added: UserCapability[]; removed: UserCapability[]; previous: UserCapability[] }> {
    const previous = normalizeCapabilities(target.capabilities.map((c) => c.capability));
    const next = normalizeCapabilities(nextPermissions);

    const added = next.filter((cap) => !previous.includes(cap));
    const removed = previous.filter((cap) => !next.includes(cap));

    if (removed.length > 0) {
      await tx.userCapability.deleteMany({
        where: { userId: target.id, capability: { in: removed } },
      });
    }
    if (added.length > 0) {
      await tx.userCapability.createMany({
        data: added.map((capability) => ({
          userId: target.id,
          capability,
          grantedBy: grantedBy ?? null,
        })),
        skipDuplicates: true,
      });
    }

    const sessionsRevoked = removed.includes('APROBADOR') || removed.includes('ADMINISTRADOR');
    const projectedRole = projectCompatibilityRole(target.affiliation, next);
    const isOrganizer = computeIsAuthorizedOrganizer(next);

    const updated = await tx.user.update({
      where: { id: target.id },
      data: {
        role: projectedRole,
        ...(sessionsRevoked ? { tokenVersion: { increment: 1 } } : {}),
        ...(target.profile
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

    if (sessionsRevoked) {
      await tx.refreshToken.updateMany({
        where: { userId: target.id, isRevoked: false },
        data: { isRevoked: true },
      });
    }

    return {
      user: this.toDomain(updated),
      sessionsRevoked,
      added,
      removed,
      previous,
    };
  }

  async findById(id: string): Promise<User | null> {
    const entity = await this.prisma.user.findUnique({
      where: { id },
      include: USER_RELATIONS_INCLUDE,
    });
    return entity ? this.toDomain(entity) : null;
  }

  async findPaginated(filters: UserQueryFilters): Promise<PaginatedResult<User>> {
    const where: Prisma.UserWhereInput = {};

    if (filters.role) {
      where.role = filters.role;
    }
    if (filters.permission) {
      where.capabilities = { some: { capability: filters.permission } };
    }
    if (filters.isActive !== undefined) {
      where.isActive = filters.isActive;
    }
    if (filters.facultyId) {
      where.profile = { facultyId: filters.facultyId };
    }
    if (filters.q) {
      where.OR = [
        { email: { contains: filters.q, mode: 'insensitive' } },
        { profile: { fullName: { contains: filters.q, mode: 'insensitive' } } },
      ];
    }

    const [total, entities] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        include: USER_RELATIONS_INCLUDE,
        skip: (filters.page - 1) * filters.limit,
        take: filters.limit,
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      items: entities.map((e) => this.toDomain(e)),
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
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        profile: {
          upsert: {
            create: {
              fullName: data.fullName ?? 'Usuario',
              academicProgram: data.academicProgram ?? null,
              semester: data.semester ?? null,
              interests: data.interests ?? [],
              avatarUrl: data.avatarUrl ?? null,
              useMicrosoftPhoto: data.useMicrosoftPhoto ?? true,
              emailReminders: data.emailReminders ?? true,
              habeasDataAcceptedAt: new Date(),
            },
            update: {
              ...(data.fullName !== undefined ? { fullName: data.fullName } : {}),
              ...(data.academicProgram !== undefined ? { academicProgram: data.academicProgram } : {}),
              ...(data.semester !== undefined ? { semester: data.semester } : {}),
              ...(data.interests !== undefined ? { interests: data.interests } : {}),
              ...(data.avatarUrl !== undefined ? { avatarUrl: data.avatarUrl } : {}),
              ...(data.useMicrosoftPhoto !== undefined ? { useMicrosoftPhoto: data.useMicrosoftPhoto } : {}),
              ...(data.emailReminders !== undefined ? { emailReminders: data.emailReminders } : {}),
            },
          },
        },
      },
      include: USER_RELATIONS_INCLUDE,
    });
    return this.toDomain(updated);
  }

  async updatePermissions(params: UpdatePermissionsParams): Promise<UpdatePermissionsResult> {
    return this.prisma.$transaction(async (tx) => {
      await this.acquireGovernanceLock(tx);

      const target = await tx.user.findUnique({
        where: { id: params.userId },
        include: USER_RELATIONS_INCLUDE,
      });
      if (!target) {
        throw new ResourceNotFoundException('Persona no encontrada.');
      }
      if (!target.isActive) {
        throw new ConflictException('No se pueden modificar los permisos de una cuenta desactivada o anonimizada.');
      }

      const previous = normalizeCapabilities(target.capabilities.map((c) => c.capability));
      const next = normalizeCapabilities(params.permissions);
      const removesAdmin = previous.includes('ADMINISTRADOR') && !next.includes('ADMINISTRADOR');

      if (removesAdmin) {
        await this.assertAdminInvariantsForRemoval(
          tx,
          params.userId,
          true,
          params.actorId,
          'No puedes dejar el sistema sin administradores activos ni auto-revocarte.',
        );
      }

      const applied = await this.applyCapabilitySet(tx, target, next, params.actorId);

      await tx.auditLog.create({
        data: {
          actorId: params.actorId,
          action: 'USER_PERMISSIONS_UPDATED',
          targetEntity: 'User',
          targetId: params.userId,
          payload: {
            previousPermissions: applied.previous,
            permissions: applied.user.capabilities,
            added: applied.added,
            removed: applied.removed,
            sessionsRevoked: applied.sessionsRevoked,
          } as Prisma.InputJsonValue,
          ipAddress: params.ipAddress,
        },
      });

      return { user: applied.user, sessionsRevoked: applied.sessionsRevoked };
    });
  }

  async updateRole(userId: string, role: UserRole, actorId?: string): Promise<User> {
    return this.prisma.$transaction(async (tx) => {
      await this.acquireGovernanceLock(tx);

      const target = await tx.user.findUnique({
        where: { id: userId },
        include: USER_RELATIONS_INCLUDE,
      });
      if (!target) {
        throw new ResourceNotFoundException('Usuario no encontrado.');
      }

      const previous = normalizeCapabilities(target.capabilities.map((c) => c.capability));
      const mapped = mapLegacyRoleToAuthz(
        role,
        target.email,
        target.profile?.isAuthorizedOrganizer ?? false,
        target.isEmailVerified,
      );
      const removesAdmin = previous.includes('ADMINISTRADOR') && !mapped.capabilities.includes('ADMINISTRADOR');

      if (removesAdmin) {
        await this.assertAdminInvariantsForRemoval(tx, userId, true, actorId);
      }

      const applied = await this.applyCapabilitySet(tx, target, mapped.capabilities, actorId);
      return applied.user;
    });
  }

  async updateStatus(userId: string, isActive: boolean, actorId?: string): Promise<User> {
    return this.prisma.$transaction(async (tx) => {
      await this.acquireGovernanceLock(tx);

      const target = await tx.user.findUnique({
        where: { id: userId },
        include: USER_RELATIONS_INCLUDE,
      });
      if (!target) {
        throw new ResourceNotFoundException('Usuario no encontrado.');
      }

      if (!isActive) {
        if (actorId && actorId === userId) {
          throw new ConflictException('No puedes desactivar tu propia cuenta.');
        }
        const hadAdmin = target.isActive && target.capabilities.some((c) => c.capability === 'ADMINISTRADOR');
        if (hadAdmin) {
          const activeAdmins = await this.countActiveAdmins(tx);
          if (activeAdmins <= 1) {
            throw new ConflictException('No puedes desactivar al último administrador activo.');
          }
        }
      }

      const updated = await tx.user.update({
        where: { id: userId },
        data: {
          isActive,
          ...(isActive ? {} : { tokenVersion: { increment: 1 } }),
        },
        include: USER_RELATIONS_INCLUDE,
      });

      if (!isActive) {
        await tx.refreshToken.updateMany({
          where: { userId, isRevoked: false },
          data: { isRevoked: true },
        });
      }

      return this.toDomain(updated);
    });
  }

  async updateOrganizerStatus(userId: string, isAuthorized: boolean): Promise<User> {
    return this.prisma.$transaction(async (tx) => {
      const target = await tx.user.findUnique({
        where: { id: userId },
        include: USER_RELATIONS_INCLUDE,
      });
      if (!target) {
        throw new ResourceNotFoundException('Usuario no encontrado.');
      }

      // Legacy compatibility endpoint synchronizes ONLY the PUBLICADOR capability (D-01).
      const currentCaps = normalizeCapabilities(target.capabilities.map((c) => c.capability));
      const nextCaps: UserCapability[] = isAuthorized
        ? normalizeCapabilities([...currentCaps, 'PUBLICADOR'])
        : currentCaps.filter((cap) => cap !== 'PUBLICADOR');

      const applied = await this.applyCapabilitySet(tx, target, nextCaps);
      return applied.user;
    });
  }

  async updatePassword(userId: string, newPasswordHash: string): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash: newPasswordHash },
    });
  }

  private isAnonymizedEntity(entity: {
    id: string;
    email: string;
    isActive: boolean;
    profile: { fullName: string } | null;
  }): boolean {
    if (entity.email === `anonymized_${entity.id}@anonymized.invalid`) {
      return true;
    }
    return (
      !entity.isActive &&
      entity.email.startsWith('anonymized_') &&
      entity.profile?.fullName === 'Usuario Anonimizado'
    );
  }

  private async assertActiveAdminActorInTx(tx: Prisma.TransactionClient, actorId: string): Promise<void> {
    const actorEntity = await tx.user.findUnique({
      where: { id: actorId },
      select: {
        isActive: true,
        capabilities: { select: { capability: true } },
      },
    });
    if (
      !actorEntity ||
      !actorEntity.isActive ||
      !actorEntity.capabilities.some((c) => c.capability === 'ADMINISTRADOR')
    ) {
      throw new ForbiddenException('Solo los administradores pueden hacer esto.', 'ACCESS_DENIED');
    }
  }

  private async resolveSubstituteOrganizerInTx(
    tx: Prisma.TransactionClient,
    substituteId: string,
    targetUserId: string,
  ): Promise<PersistedUserEntity> {
    if (substituteId === targetUserId) {
      throw new ConflictException('El organizador sustituto debe ser distinto al titular a anonimizar.');
    }
    const substitute = await tx.user.findUnique({
      where: { id: substituteId },
      include: USER_RELATIONS_INCLUDE,
    });
    if (!substitute) {
      throw new ResourceNotFoundException('Persona no encontrada.');
    }
    if (!substitute.isActive || this.isAnonymizedEntity(substitute)) {
      throw new ConflictException('El organizador sustituto debe ser una cuenta activa y no anonimizada.');
    }
    const hasValidCapability = substitute.capabilities.some(
      (c) => c.capability === 'PUBLICADOR' || c.capability === 'ADMINISTRADOR',
    );
    if (!hasValidCapability) {
      throw new ConflictException(
        'El organizador sustituto debe contar con capacidad PUBLICADOR o ADMINISTRADOR.',
      );
    }
    return substitute;
  }

  async findPersonalDataExport(userId: string): Promise<PersonalDataExportRecord | null> {
    const entity = await this.prisma.user.findUnique({
      where: { id: userId },
      include: USER_RELATIONS_INCLUDE,
    });
    if (!entity) return null;

    const [registrations, favorites, questions, reportsCreated, notifications] = await Promise.all([
      this.prisma.eventRegistration.findMany({
        where: { userId },
        include: { event: { select: { title: true, startTime: true } } },
        orderBy: { registeredAt: 'desc' },
      }),
      this.prisma.eventFavorite.findMany({
        where: { userId },
        include: { event: { select: { title: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.eventQuestion.findMany({
        where: { userId },
        include: { event: { select: { title: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.eventReport.findMany({
        where: { reporterUserId: userId },
        include: { event: { select: { title: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.inAppNotification.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      user: this.toDomain(entity),
      registrations: registrations.map((r) => ({
        id: r.id,
        eventId: r.eventId,
        eventTitle: r.event.title,
        status: r.status,
        registeredAt: r.registeredAt,
        cancelledAt: r.cancelledAt,
        eventStartTime: r.event.startTime,
      })),
      favorites: favorites.map((f) => ({
        id: f.id,
        eventId: f.eventId,
        eventTitle: f.event.title,
        createdAt: f.createdAt,
      })),
      questions: questions.map((q) => ({
        id: q.id,
        eventId: q.eventId,
        eventTitle: q.event.title,
        question: q.question,
        answer: q.answer,
        answeredAt: q.answeredAt,
        isPublic: q.isPublic,
        createdAt: q.createdAt,
      })),
      reportsCreated: reportsCreated.map((rep) => ({
        id: rep.id,
        eventId: rep.eventId,
        eventTitle: rep.event.title,
        reason: rep.reason,
        description: rep.description,
        status: rep.status,
        resolutionNotes: rep.resolutionNotes,
        createdAt: rep.createdAt,
        reviewedAt: rep.reviewedAt,
      })),
      notifications: notifications.map((n) => ({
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
  }

  async anonymizeUserByAdmin(params: AnonymizeUserParams): Promise<AnonymizeUserResult> {
    return this.prisma.$transaction(async (tx) => {
      await this.acquireGovernanceLock(tx);
      await this.assertActiveAdminActorInTx(tx, params.actorId);

      const target = await tx.user.findUnique({
        where: { id: params.targetUserId },
        include: USER_RELATIONS_INCLUDE,
      });
      if (!target) {
        throw new ResourceNotFoundException('Persona no encontrada.');
      }
      if (this.isAnonymizedEntity(target)) {
        throw new ConflictException('La cuenta ya fue anonimizada previamente.');
      }
      if (params.actorId === params.targetUserId) {
        throw new ConflictException('No puedes anonimizar tu propia cuenta.');
      }

      const hadActiveAdmin = target.isActive && target.capabilities.some((c) => c.capability === 'ADMINISTRADOR');
      if (hadActiveAdmin && (await this.countActiveAdmins(tx)) <= 1) {
        throw new ConflictException('No puedes dejar el sistema sin administradores activos.');
      }

      const now = new Date();
      const futureActiveEvents = await tx.event.findMany({
        where: {
          organizerId: params.targetUserId,
          endTime: { gt: now },
          status: { in: ['PUBLICADO', 'PENDIENTE_APROBACION'] },
        },
        select: { id: true },
      });

      const substitute = params.transferOrganizerToId
        ? await this.resolveSubstituteOrganizerInTx(tx, params.transferOrganizerToId, params.targetUserId)
        : null;

      if (futureActiveEvents.length > 0 && !substitute) {
        throw new ConflictException('Primero cancela o especifica transferOrganizerToId para los eventos futuros.');
      }

      await tx.userCapability.deleteMany({ where: { userId: params.targetUserId } });
      await tx.refreshToken.updateMany({
        where: { userId: params.targetUserId, isRevoked: false },
        data: { isRevoked: true },
      });
      await tx.user.update({
        where: { id: params.targetUserId },
        data: {
          email: `anonymized_${params.targetUserId}@anonymized.invalid`,
          passwordHash: null,
          microsoftOid: null,
          microsoftTenantId: null,
          lastLoginAt: null,
          isEmailVerified: false,
          role: 'ESTUDIANTE',
          affiliation: 'ESTUDIANTE',
          isActive: false,
          tokenVersion: { increment: 1 },
          failedLoginAttempts: 0,
          lockedUntil: null,
          passwordResetToken: null,
          passwordResetExpiresAt: null,
          emailVerificationToken: null,
          emailVerificationExpiresAt: null,
          ...(target.profile
            ? {
                profile: {
                  update: {
                    fullName: 'Usuario Anonimizado',
                    facultyId: null,
                    academicProgram: null,
                    semester: null,
                    interests: [],
                    avatarUrl: null,
                    useMicrosoftPhoto: false,
                    emailReminders: false,
                    isAuthorizedOrganizer: false,
                  },
                },
              }
            : {}),
        },
      });

      const futureConfirmedRegs = await tx.eventRegistration.findMany({
        where: {
          userId: params.targetUserId,
          status: 'CONFIRMADA',
          event: { startTime: { gt: now } },
        },
        select: {
          id: true,
          eventId: true,
          event: { select: { status: true, maxCapacity: true, availableCapacity: true } },
        },
      });

      if (futureConfirmedRegs.length > 0) {
        await tx.eventRegistration.updateMany({
          where: {
            id: { in: futureConfirmedRegs.map((r) => r.id) },
            status: 'CONFIRMADA',
          },
          data: { status: 'CANCELADA', cancelledAt: now },
        });

        for (const reg of futureConfirmedRegs) {
          if (
            reg.event.status !== 'CANCELADO' &&
            reg.event.status !== 'ARCHIVADO' &&
            reg.event.maxCapacity !== null &&
            reg.event.availableCapacity !== null
          ) {
            await tx.event.updateMany({
              where: {
                id: reg.eventId,
                maxCapacity: { not: null },
                availableCapacity: { lt: reg.event.maxCapacity },
              },
              data: { availableCapacity: { increment: 1 } },
            });
          }
        }
      }

      const transferredIds = futureActiveEvents.map((e) => e.id);
      let handledEventsCount = 0;
      if (transferredIds.length > 0 && substitute) {
        const substituteName = substitute.profile?.fullName?.trim() || 'Organizador Institucional';
        const transferred = await tx.event.updateMany({
          where: { id: { in: transferredIds }, organizerId: params.targetUserId },
          data: { organizerId: substitute.id, organizerName: substituteName },
        });
        handledEventsCount = transferred.count;
      }

      await tx.event.updateMany({
        where: {
          organizerId: params.targetUserId,
          ...(transferredIds.length > 0 ? { id: { notIn: transferredIds } } : {}),
        },
        data: { organizerName: 'Usuario Anonimizado' },
      });

      await tx.eventFavorite.deleteMany({ where: { userId: params.targetUserId } });
      await tx.eventQuestion.updateMany({
        where: { userId: params.targetUserId },
        data: { authorName: 'Usuario Anonimizado' },
      });
      await tx.inAppNotification.deleteMany({ where: { userId: params.targetUserId } });

      await tx.notificationOutbox.updateMany({
        where: { recipientId: params.targetUserId, status: { in: ['PENDIENTE', 'EN_PROCESO'] } },
        data: {
          status: 'FALLIDO',
          destination: null,
          subject: 'Notificación cancelada por anonimización',
          content: '[CONTENIDO ELIMINADO]',
          payload: {} as Prisma.InputJsonValue,
          lastError: 'Canceled due to user anonymization',
        },
      });
      await tx.notificationOutbox.updateMany({
        where: { recipientId: params.targetUserId, status: { in: ['ENVIADO', 'FALLIDO'] } },
        data: {
          destination: null,
          content: '[CONTENIDO ELIMINADO]',
          payload: {} as Prisma.InputJsonValue,
        },
      });

      await tx.auditLog.create({
        data: {
          actorId: params.actorId,
          action: 'USER_ANONYMIZED',
          targetEntity: 'User',
          targetId: params.targetUserId,
          payload: {
            requestReference: params.requestReference,
            reasonProvided: true,
            reasonLength: params.reason.length,
            canceledRegistrationsCount: futureConfirmedRegs.length,
            handledEventsCount,
            ...(params.transferOrganizerToId ? { transferOrganizerToId: params.transferOrganizerToId } : {}),
          } as Prisma.InputJsonValue,
          ipAddress: params.ipAddress,
        },
      });

      return {
        anonymizedUserId: params.targetUserId,
        anonymizedAt: now,
        canceledRegistrationsCount: futureConfirmedRegs.length,
        handledEventsCount,
      };
    });
  }

  async cleanupSuspendedUserActivities(
    userId: string,
  ): Promise<{ cancelledEvents: number; cancelledRegistrations: number }> {
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const eventsRes = await tx.event.updateMany({
        where: {
          organizerId: userId,
          startTime: { gt: now },
          status: { in: ['PENDIENTE_APROBACION', 'PUBLICADO'] },
        },
        data: {
          status: 'CANCELADO',
          rejectionReason: 'Actividad cancelada automáticamente por suspensión disciplinaria de la cuenta de usuario.',
        },
      });

      const registrationsRes = await tx.eventRegistration.updateMany({
        where: {
          userId,
          status: 'CONFIRMADA',
        },
        data: {
          status: 'CANCELADA',
          cancelledAt: now,
        },
      });

      return {
        cancelledEvents: eventsRes.count,
        cancelledRegistrations: registrationsRes.count,
      };
    });
  }

  async logAudit(entry: AuditLogPayload): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        actorId: entry.actorId ?? null,
        action: entry.action,
        targetEntity: entry.targetEntity,
        targetId: entry.targetId,
        payload: (entry.payload as Prisma.InputJsonValue) ?? undefined,
        ipAddress: entry.ipAddress,
      },
    });
  }
}

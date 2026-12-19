import type { Prisma, PrismaClient } from '@prisma/client';
import type { TransactionContext } from '../../../../shared/application/unit-of-work';
import {
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import {
  runInPrismaTransaction,
  unwrapTransactionClient,
} from '../../../../shared/persistence/prisma-transaction';
import { getAuditCorrelationFields } from '../../../../shared/persistence/prisma-audit-correlation';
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
import { sanitizeAuditTicketReference } from '../../models/domain/arco-privacy';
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
} from '../user-profile.repository';
import { isValidManagedObjectKey } from '../../../../shared/application/blob-storage';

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
  constructor(
    private readonly prisma: PrismaClient,
    private readonly clock: () => Date = () => new Date(),
  ) {}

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
    return tx.user.count({
      where: {
        isActive: true,
        capabilities: { some: { capability: 'ADMINISTRADOR' } },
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
    txContext?: TransactionContext,
  ): Promise<User> {
    const db = txContext
      ? unwrapTransactionClient<Prisma.TransactionClient>(txContext)
      : this.prisma;
    const updated = await db.user.update({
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

  async updateProfileAvatar(
    userId: string,
    data: { avatarUrl: string | null; useMicrosoftPhoto?: boolean },
    txContext?: TransactionContext,
  ): Promise<UpdateProfileAvatarResult> {
    return runInPrismaTransaction(this.prisma, txContext, async (tx) => {
      const lockedUsers = await tx.$queryRaw<Array<{ id: string; is_active: boolean }>>`
        SELECT id, is_active
        FROM auth_schema.users
        WHERE id = ${userId}
        FOR UPDATE
      `;
      const targetUser = lockedUsers[0];
      if (!targetUser) {
        throw new ResourceNotFoundException('Usuario no encontrado.');
      }
      if (!targetUser.is_active) {
        throw new ForbiddenException('La cuenta de usuario se encuentra inactiva.');
      }

      const currentProfile = await tx.userProfile.findUnique({
        where: { userId },
        select: { avatarUrl: true },
      });

      const updated = await tx.user.update({
        where: { id: userId },
        data: {
          profile: {
            upsert: {
              create: {
                fullName: 'Usuario',
                avatarUrl: data.avatarUrl,
                useMicrosoftPhoto: data.useMicrosoftPhoto ?? true,
                emailReminders: true,
                habeasDataAcceptedAt: new Date(),
              },
              update: {
                avatarUrl: data.avatarUrl,
                ...(data.useMicrosoftPhoto !== undefined ? { useMicrosoftPhoto: data.useMicrosoftPhoto } : {}),
              },
            },
          },
        },
        include: USER_RELATIONS_INCLUDE,
      });

      return {
        user: this.toDomain(updated),
        previousAvatarUrl: currentProfile?.avatarUrl ?? null,
      };
    });
  }

  async findPendingMediaBlobCleanups(limit = 20): Promise<PendingMediaBlobCleanup[]> {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = await this.prisma.$queryRaw<
      Array<{
        target_id: string;
        payload: Prisma.JsonValue;
        created_at: Date;
      }>
    >`
      SELECT pending.target_id, pending.payload, pending.created_at
      FROM (
        SELECT DISTINCT ON (p.target_id)
          p.target_id,
          p.payload,
          p.created_at
        FROM auth_schema.audit_logs AS p
        WHERE p.target_entity = 'MediaBlob'
          AND p.action = 'MEDIA_BLOB_CLEANUP_PENDING'
          AND NOT EXISTS (
            SELECT 1
            FROM auth_schema.audit_logs AS c
            WHERE c.target_entity = 'MediaBlob'
              AND c.action = 'MEDIA_BLOB_CLEANUP_COMPLETED'
              AND c.target_id = p.target_id
              AND c.created_at >= p.created_at
          )
        ORDER BY p.target_id, p.created_at ASC
      ) AS pending
      ORDER BY pending.created_at ASC
      LIMIT ${safeLimit}
    `;

    const results: PendingMediaBlobCleanup[] = [];
    for (const row of rows) {
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      const container = payload.container;
      const objectKey = payload.objectKey;
      if (
        (container === 'posters' || container === 'avatars') &&
        typeof objectKey === 'string' &&
        isValidManagedObjectKey(objectKey)
      ) {
        results.push({
          targetId: row.target_id,
          container,
          objectKey,
          sourceOperation: typeof payload.sourceOperation === 'string' ? payload.sourceOperation : 'unknown',
          createdAt: row.created_at,
        });
      }
    }

    return results;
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
      if (!target.isActive || this.isAnonymizedEntity(target)) {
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

      await this.assertActiveAdminActorInTx(tx, params.actorId);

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
          ...getAuditCorrelationFields(),
        },
      });

      return { user: applied.user, sessionsRevoked: applied.sessionsRevoked };
    });
  }

  async updateRole(userId: string, role: UserRole, actorId: string): Promise<User> {
    return this.prisma.$transaction(async (tx) => {
      await this.acquireGovernanceLock(tx);

      const target = await tx.user.findUnique({
        where: { id: userId },
        include: USER_RELATIONS_INCLUDE,
      });
      if (!target) {
        throw new ResourceNotFoundException('Usuario no encontrado.');
      }
      if (this.isAnonymizedEntity(target)) {
        throw new ConflictException('No se pueden modificar los permisos de una cuenta anonimizada.');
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

      await this.assertActiveAdminActorInTx(tx, actorId);

      const applied = await this.applyCapabilitySet(tx, target, mapped.capabilities, actorId);
      return applied.user;
    });
  }

  async updateStatus(params: UpdateStatusParams, txContext?: TransactionContext): Promise<UpdateStatusResult> {
    return runInPrismaTransaction(this.prisma, txContext, async (tx) => {
      await this.acquireGovernanceLock(tx);

      const target = await tx.user.findUnique({
        where: { id: params.userId },
        include: USER_RELATIONS_INCLUDE,
      });
      if (!target) {
        throw new ResourceNotFoundException('Usuario no encontrado.');
      }
      if (this.isAnonymizedEntity(target)) {
        throw new ConflictException('No se puede modificar el estado de una cuenta anonimizada.');
      }

      if (!params.isActive) {
        if (params.actorId === params.userId) {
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

      await this.assertActiveAdminActorInTx(tx, params.actorId);

      const shouldCascadeDeactivation = target.isActive && !params.isActive;
      const updated = await tx.user.update({
        where: { id: params.userId },
        data: {
          isActive: params.isActive,
          ...(shouldCascadeDeactivation ? { tokenVersion: { increment: 1 } } : {}),
        },
        include: USER_RELATIONS_INCLUDE,
      });

      let cancelledPendingEvents = 0;
      let revertedPublishedEvents = 0;
      let cancelledRegistrations = 0;
      let revertedEventsDetail: Array<{ id: string; title: string }> = [];
      let alertRecipients: Array<{ id: string; email: string }> = [];

      if (!params.isActive) {
        await tx.refreshToken.updateMany({
          where: { userId: params.userId, isRevoked: false },
          data: { isRevoked: true },
        });
      }

      if (shouldCascadeDeactivation) {
        const now = this.clock();

        // Lock all events touched by organizer cascade or user registrations in sorted id order (deadlock-free DAG).
        const lockedEvents = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id"
          FROM events_schema.events
          WHERE "organizer_id" = ${params.userId}
             OR "id" IN (
               SELECT "event_id"
               FROM events_schema.event_registrations
               WHERE "user_id" = ${params.userId}
                 AND "status" = 'CONFIRMADA'::"events_schema"."RegistrationStatus"
             )
          ORDER BY "id"
          FOR UPDATE
        `;

        if (lockedEvents.length > 0) {
          const reasonText = params.reason?.trim() || 'Desactivación administrativa de la cuenta.';
          const pendingRes = await tx.event.updateMany({
            where: {
              organizerId: params.userId,
              status: 'PENDIENTE_APROBACION',
            },
            data: {
              status: 'CANCELADO',
              cancellationReason: `Cuenta del organizador desactivada: ${reasonText}`,
              pendingRescheduleNotice: false,
              stateVersion: { increment: 1 },
            },
          });
          cancelledPendingEvents = pendingRes.count;

          const futurePublishedEvents = await tx.event.findMany({
            where: {
              organizerId: params.userId,
              status: 'PUBLICADO',
              startTime: { gt: now },
            },
            select: { id: true, title: true },
            orderBy: { id: 'asc' },
          });

          if (futurePublishedEvents.length > 0) {
            const revertedRes = await tx.event.updateMany({
              where: {
                id: { in: futurePublishedEvents.map((e) => e.id) },
                organizerId: params.userId,
                status: 'PUBLICADO',
              },
              data: {
                status: 'PENDIENTE_APROBACION',
                stateVersion: { increment: 1 },
              },
            });
            revertedPublishedEvents = revertedRes.count;
            revertedEventsDetail = futurePublishedEvents;

            alertRecipients = await tx.user.findMany({
              where: {
                isActive: true,
                id: { not: params.userId },
                NOT: { email: { startsWith: 'anonymized_' } },
                capabilities: {
                  some: { capability: { in: ['APROBADOR', 'ADMINISTRADOR'] } },
                },
              },
              select: { id: true, email: true },
            });
          }

          const canceledRegs = await tx.$queryRaw<Array<{ eventId: string }>>`
            UPDATE events_schema.event_registrations AS r
            SET "status" = 'CANCELADA'::"events_schema"."RegistrationStatus",
                "cancelled_at" = ${now}
            FROM events_schema.events AS e
            WHERE r."event_id" = e."id"
              AND r."user_id" = ${params.userId}
              AND r."status" = 'CONFIRMADA'::"events_schema"."RegistrationStatus"
              AND e."start_time" > ${now}
            RETURNING r."event_id" AS "eventId"
          `;
          cancelledRegistrations = canceledRegs.length;

          const releaseByEvent = new Map<string, number>();
          for (const row of canceledRegs) {
            releaseByEvent.set(row.eventId, (releaseByEvent.get(row.eventId) ?? 0) + 1);
          }

          const sortedEventReleases = [...releaseByEvent.entries()].sort(([a], [b]) => a.localeCompare(b));
          for (const [eventId, releaseCount] of sortedEventReleases) {
            await tx.$executeRaw`
              UPDATE events_schema.events
              SET "available_capacity" = LEAST("max_capacity", "available_capacity" + CAST(${releaseCount} AS INTEGER))
              WHERE "id" = ${eventId}
                AND "status" IN (
                  'PUBLICADO'::"events_schema"."EventStatus",
                  'PENDIENTE_APROBACION'::"events_schema"."EventStatus"
                )
                AND "max_capacity" IS NOT NULL
                AND "available_capacity" IS NOT NULL
                AND "available_capacity" < "max_capacity"
            `;
          }
        }
      }

      if (!params.skipAudit) {
        await tx.auditLog.create({
          data: {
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
                    priorityAlertsCreated: 0,
                  }
                : {}),
            } as Prisma.InputJsonValue,
            ipAddress: params.ipAddress,
            ...getAuditCorrelationFields(),
          },
        });
      }

      return {
        user: this.toDomain(updated),
        cancelledPendingEvents,
        revertedPublishedEvents,
        cancelledRegistrations,
        priorityAlertsCreated: 0,
        updatedTokenVersion: updated.tokenVersion,
        revertedEventsDetail,
        alertRecipients,
      };
    });
  }

  async updateOrganizerStatus(userId: string, isAuthorized: boolean, actorId: string): Promise<User> {
    return this.prisma.$transaction(async (tx) => {
      await this.acquireGovernanceLock(tx);

      const target = await tx.user.findUnique({
        where: { id: userId },
        include: USER_RELATIONS_INCLUDE,
      });
      if (!target) {
        throw new ResourceNotFoundException('Usuario no encontrado.');
      }
      if (this.isAnonymizedEntity(target)) {
        throw new ConflictException('No se pueden modificar los permisos de una cuenta anonimizada.');
      }

      await this.assertActiveAdminActorInTx(tx, actorId);

      // Legacy compatibility endpoint synchronizes ONLY the PUBLICADOR capability (D-01).
      const currentCaps = normalizeCapabilities(target.capabilities.map((c) => c.capability));
      const nextCaps: UserCapability[] = isAuthorized
        ? normalizeCapabilities([...currentCaps, 'PUBLICADOR'])
        : currentCaps.filter((cap) => cap !== 'PUBLICADOR');

      const applied = await this.applyCapabilitySet(tx, target, nextCaps, actorId);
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

  async exportSelfPersonalData<T>(params: SelfDataExportTxParams<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        const entity = await tx.user.findUnique({
          where: { id: params.userId },
          include: USER_RELATIONS_INCLUDE,
        });
        if (!entity) {
          throw new ResourceNotFoundException('Usuario no encontrado.');
        }

        const payload = params.buildExport(this.toDomain(entity));

        await tx.auditLog.create({
          data: {
            actorId: params.userId,
            action: 'DATA_EXPORT_SELF_DEPRECATED',
            targetEntity: 'User',
            targetId: params.userId,
            payload: { selfServiceDeprecated: true } as Prisma.InputJsonValue,
            ipAddress: params.ipAddress,
            ...getAuditCorrelationFields(),
          },
        });

        return payload;
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async exportAdminPersonalData<T>(
    params: AdminDataExportTxParams<T>,
    txContext?: TransactionContext,
  ): Promise<T> {
    const runExport = async (tx: Prisma.TransactionClient) => {
      await this.assertActiveAdminActorInTx(tx, params.actorId);

      const entity = await tx.user.findUnique({
        where: { id: params.targetUserId },
        include: USER_RELATIONS_INCLUDE,
      });
      if (!entity) {
        throw new ResourceNotFoundException('Persona no encontrada.');
      }

      // Minimal explicit `select` prevents fetching third-party responder/reviewer IDs or moderator notes from DB.
      const [registrations, favorites, questions, reportsCreated] = await Promise.all([
        tx.eventRegistration.findMany({
          where: { userId: params.targetUserId },
          select: {
            id: true,
            eventId: true,
            status: true,
            registeredAt: true,
            cancelledAt: true,
            event: { select: { title: true, startTime: true } },
          },
          orderBy: { registeredAt: 'desc' },
        }),
        tx.eventFavorite.findMany({
          where: { userId: params.targetUserId },
          select: {
            id: true,
            eventId: true,
            createdAt: true,
            event: { select: { title: true } },
          },
          orderBy: { createdAt: 'desc' },
        }),
        tx.eventQuestion.findMany({
          where: { userId: params.targetUserId },
          select: {
            id: true,
            eventId: true,
            question: true,
            answer: true,
            answeredAt: true,
            isPublic: true,
            createdAt: true,
            event: { select: { title: true } },
          },
          orderBy: { createdAt: 'desc' },
        }),
        tx.eventReport.findMany({
          where: { reporterUserId: params.targetUserId },
          select: {
            id: true,
            eventId: true,
            reason: true,
            description: true,
            status: true,
            createdAt: true,
            reviewedAt: true,
            event: { select: { title: true } },
          },
          orderBy: { createdAt: 'desc' },
        }),
      ]);

      const notifications = params.notificationsOverride ?? [];

      const record: PersonalDataExportRecord = {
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

      const payload = params.buildExport(record);

      const safeTicketReference = sanitizeAuditTicketReference(params.ticketReference);
      await tx.auditLog.create({
        data: {
          actorId: params.actorId,
          action: 'DATA_EXPORT_ADMIN',
          targetEntity: 'User',
          targetId: params.targetUserId,
          payload: (safeTicketReference ? { ticketReference: safeTicketReference } : {}) as Prisma.InputJsonValue,
          ipAddress: params.ipAddress,
          ...getAuditCorrelationFields(),
        },
      });

      return payload;
    };

    if (txContext !== undefined) {
      return runInPrismaTransaction(this.prisma, txContext, runExport);
    }

    return this.prisma.$transaction(runExport, { isolationLevel: 'RepeatableRead' });
  }

  async anonymizeUserByAdmin(
    params: AnonymizeUserParams,
    txContext?: TransactionContext,
  ): Promise<AnonymizeUserResult> {
    return runInPrismaTransaction(this.prisma, txContext, async (tx) => {
      await this.acquireGovernanceLock(tx);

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

      await this.assertActiveAdminActorInTx(tx, params.actorId);

      // Lock organizer events first to prevent a concurrent transition (e.g. BORRADOR -> PUBLICADO) from slipping past MC-RN-036.
      await tx.$executeRaw`
        SELECT "id" FROM events_schema.events
        WHERE "organizer_id" = ${params.targetUserId}
        ORDER BY "id"
        FOR UPDATE
      `;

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

      const canceledRegs = await tx.$queryRaw<Array<{ eventId: string }>>`
        UPDATE events_schema.event_registrations AS r
        SET "status" = 'CANCELADA'::"events_schema"."RegistrationStatus",
            "cancelled_at" = ${now}
        FROM events_schema.events AS e
        WHERE r."event_id" = e."id"
          AND r."user_id" = ${params.targetUserId}
          AND r."status" = 'CONFIRMADA'::"events_schema"."RegistrationStatus"
          AND e."start_time" > ${now}
        RETURNING r."event_id" AS "eventId"
      `;

      const releaseByEvent = new Map<string, number>();
      for (const row of canceledRegs) {
        releaseByEvent.set(row.eventId, (releaseByEvent.get(row.eventId) ?? 0) + 1);
      }

      const sortedEventReleases = [...releaseByEvent.entries()].sort(([a], [b]) => a.localeCompare(b));
      for (const [eventId, releaseCount] of sortedEventReleases) {
        await tx.$executeRaw`
          UPDATE events_schema.events
          SET "available_capacity" = LEAST("max_capacity", "available_capacity" + CAST(${releaseCount} AS INTEGER))
          WHERE "id" = ${eventId}
            AND "status" IN (
              'PUBLICADO'::"events_schema"."EventStatus",
              'PENDIENTE_APROBACION'::"events_schema"."EventStatus"
            )
            AND "max_capacity" IS NOT NULL
            AND "available_capacity" IS NOT NULL
            AND "available_capacity" < "max_capacity"
        `;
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
      const identityMatchers = {
        email: target.email,
        fullName: target.profile?.fullName ?? null,
        verificationToken: target.emailVerificationToken,
        passwordResetToken: target.passwordResetToken,
        microsoftOid: target.microsoftOid,
      };

      if (!params.skipAudit) {
        const safeRequestReference = sanitizeAuditTicketReference(params.requestReference) ?? params.requestReference;
        await tx.auditLog.create({
          data: {
            actorId: params.actorId,
            action: 'USER_ANONYMIZED',
            targetEntity: 'User',
            targetId: params.targetUserId,
            payload: {
              requestReference: safeRequestReference,
              reasonProvided: true,
              reasonLength: params.reason.length,
              canceledRegistrationsCount: canceledRegs.length,
              handledEventsCount,
              ...(params.transferOrganizerToId ? { transferOrganizerToId: params.transferOrganizerToId } : {}),
            } as Prisma.InputJsonValue,
            ipAddress: params.ipAddress,
            ...getAuditCorrelationFields(),
          },
        });
      }

      return {
        anonymizedUserId: params.targetUserId,
        anonymizedAt: now,
        canceledRegistrationsCount: canceledRegs.length,
        handledEventsCount,
        previousAvatarUrl: target.profile?.avatarUrl ?? null,
        identityMatchers,
      };
    });
  }

  async logAudit(entry: AuditLogPayload, txContext?: TransactionContext): Promise<void> {
    const db = txContext
      ? unwrapTransactionClient<Prisma.TransactionClient>(txContext)
      : this.prisma;
    await db.auditLog.create({
      data: {
        actorId: entry.actorId ?? null,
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

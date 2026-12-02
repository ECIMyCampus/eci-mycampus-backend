import type { Prisma, PrismaClient } from '@prisma/client';
import { User, UserProfile } from '../../../auth';
import type {
  AuditLogPayload,
  IUserProfileRepository,
  PaginatedResult,
  UserQueryFilters,
} from '../user-profile.repository';

export class PrismaUserProfileRepository implements IUserProfileRepository {
  constructor(private readonly prisma: PrismaClient) {}

  private toDomain(entity: {
    id: string;
    email: string;
    passwordHash: string | null;
    microsoftOid: string | null;
    microsoftTenantId: string | null;
    lastLoginAt: Date | null;
    isEmailVerified: boolean;
    role: any;
    isActive: boolean;
    failedLoginAttempts: number;
    lockedUntil: Date | null;
    passwordResetToken: string | null;
    passwordResetExpiresAt: Date | null;
    emailVerificationToken: string | null;
    emailVerificationExpiresAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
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
  }): User {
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
          isAuthorizedOrganizer: entity.profile.isAuthorizedOrganizer,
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

  async findById(id: string): Promise<User | null> {
    const entity = await this.prisma.user.findUnique({
      where: { id },
      include: { profile: true },
    });
    return entity ? this.toDomain(entity) : null;
  }

  async findPaginated(filters: UserQueryFilters): Promise<PaginatedResult<User>> {
    const where: Prisma.UserWhereInput = {};

    if (filters.role) {
      where.role = filters.role;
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
        include: { profile: true },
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
      include: { profile: true },
    });
    return this.toDomain(updated);
  }

  async updateRole(userId: string, role: any): Promise<User> {
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { role },
      include: { profile: true },
    });
    return this.toDomain(updated);
  }

  async updateStatus(userId: string, isActive: boolean): Promise<User> {
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { isActive },
      include: { profile: true },
    });
    return this.toDomain(updated);
  }

  async updateOrganizerStatus(userId: string, isAuthorized: boolean): Promise<User> {
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        profile: {
          update: { isAuthorizedOrganizer: isAuthorized },
        },
      },
      include: { profile: true },
    });
    return this.toDomain(updated);
  }

  async updatePassword(userId: string, newPasswordHash: string): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash: newPasswordHash },
    });
  }

  async anonymizeUserData(userId: string): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        email: `anonymized_${userId}@mail.escuelaing.edu.co`,
        passwordHash: null,
        microsoftOid: null,
        microsoftTenantId: null,
        isActive: false,
        profile: {
          update: {
            fullName: 'Usuario Anonimizado',
            academicProgram: null,
            semester: null,
            interests: [],
            avatarUrl: null,
            useMicrosoftPhoto: false,
            emailReminders: false,
          },
        },
      },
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

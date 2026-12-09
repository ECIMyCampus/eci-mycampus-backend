import {
  BadRequestException,
  LocalAuthDisabledException,
  ResourceNotFoundException,
  UnauthorizedException,
} from '../../../../shared/errors/app.exception';
import {
  ADMIN_ONLY_FORBIDDEN_MESSAGE,
  assertHasCapability,
  resolveAdminActorId,
} from '../../../../shared/security/identity';
import type { AppLogger } from '../../../../shared/utils/logger';
import type { User } from '../../../auth';
import type {
  AdminDataExportQueryDTO,
  AdminUsersQueryDTO,
  AnonymizeUserRequestDTO,
  ChangePasswordRequestDTO,
  UpdateOrganizerStatusRequestDTO,
  UpdateProfileRequestDTO,
  UpdateUserPermissionsRequestDTO,
  UpdateUserRoleRequestDTO,
  UpdateUserStatusRequestDTO,
} from '../../models/dto/request/user.request.dto';
import type {
  AdminUserDataExportResponseDTO,
  AnonymizeUserResponseDTO,
  PaginatedUsersResponseDTO,
  UpdateUserPermissionsResponseDTO,
  UserDataExportResponseDTO,
  UserDetailResponseDTO,
  UserPermissionsResponseDTO,
} from '../../models/dto/response/user.response.dto';
import type { IUserProfileRepository } from '../../repositories/user-profile.repository';
import type { IUsersService, UsersAdminActor } from '../users.service';

export interface IPasswordHasher {
  hash(password: string): Promise<string>;
  verify(hash: string, plain: string): Promise<boolean>;
}

const EMAIL_IN_TEXT_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const SENSITIVE_QUERY_PARAM_RE = /^(token|email|code|secret|password|authorization|key|user|userId|reporterId|answeredBy|reviewedBy)$/i;

/** Redacts third-party email addresses in text authored or routed via other actors (`MC-USR-RF-02`). */
function sanitizeThirdPartyEmails(text: string, ownerEmail: string): string {
  const normalizedOwner = ownerEmail.trim().toLowerCase();
  return text.replace(EMAIL_IN_TEXT_RE, (matched) =>
    matched.toLowerCase() === normalizedOwner ? matched : '[correo redactado]',
  );
}

/** Strips sensitive query params and external origins from notification links before ARCO export. */
function sanitizeExportLinkUrl(linkUrl: string | null, ownerEmail: string): string | null {
  if (!linkUrl) return null;
  const trimmed = linkUrl.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return null;
  }
  const parsed = new URL(trimmed, 'http://localhost');
  for (const key of [...parsed.searchParams.keys()]) {
    if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
      parsed.searchParams.delete(key);
    }
  }
  const sanitizedSearch = parsed.searchParams.toString();
  const rebuilt = `${parsed.pathname}${sanitizedSearch ? `?${sanitizedSearch}` : ''}`;
  return sanitizeThirdPartyEmails(rebuilt, ownerEmail);
}

export interface UsersServiceOptions {
  allowLocalLogin?: boolean;
}

export class UsersServiceImpl implements IUsersService {
  constructor(
    private readonly repository: IUserProfileRepository,
    private readonly passwordHasher: IPasswordHasher,
    private readonly logger: AppLogger,
    private readonly options: UsersServiceOptions = {},
  ) {}

  private toResponse(user: User): UserDetailResponseDTO {
    return {
      id: user.id!,
      email: user.email,
      affiliation: user.affiliation,
      permissions: [...user.capabilities],
      role: user.role,
      isActive: user.isActive,
      isEmailVerified: user.isEmailVerified,
      fullName: user.fullName,
      facultyId: user.facultyId,
      academicProgram: user.profile?.academicProgram ?? null,
      semester: user.profile?.semester ?? null,
      interests: user.profile?.interests ?? [],
      avatarUrl: user.profile?.avatarUrl ?? null,
      useMicrosoftPhoto: user.profile?.useMicrosoftPhoto ?? true,
      emailReminders: user.profile?.emailReminders ?? true,
      isAuthorizedOrganizer: user.isAuthorizedOrganizer,
      habeasDataAcceptedAt: (user.profile?.habeasDataAcceptedAt ?? new Date()).toISOString(),
      dataConsentVersion: user.profile?.dataConsentVersion ?? null,
      dataConsentAt: user.profile?.dataConsentAt ? user.profile.dataConsentAt.toISOString() : null,
      createdAt: (user.createdAt ?? new Date()).toISOString(),
    };
  }

  private toPermissionsResponse(user: User): UserPermissionsResponseDTO {
    return {
      userId: user.id!,
      affiliation: user.affiliation,
      permissions: [...user.capabilities],
      role: user.role,
      isAuthorizedOrganizer: user.isAuthorizedOrganizer,
      updatedAt: (user.updatedAt ?? new Date()).toISOString(),
    };
  }

  async getProfile(userId: string): Promise<UserDetailResponseDTO> {
    const user = await this.repository.findById(userId);
    if (!user) throw new ResourceNotFoundException('Usuario no encontrado.');
    return this.toResponse(user);
  }

  async updateProfile(
    userId: string,
    dto: UpdateProfileRequestDTO,
    ipAddress = 'internal',
  ): Promise<UserDetailResponseDTO> {
    const user = await this.repository.findById(userId);
    if (!user) throw new ResourceNotFoundException('Usuario no encontrado.');

    const updated = await this.repository.updateProfile(userId, {
      fullName: dto.fullName,
      academicProgram: dto.academicProgram,
      semester: dto.semester,
      interests: dto.interests,
      avatarUrl: dto.avatarUrl,
      useMicrosoftPhoto: dto.useMicrosoftPhoto,
      emailReminders: dto.emailReminders,
    });

    await this.repository.logAudit({
      actorId: userId,
      action: 'USER_PROFILE_UPDATED',
      targetEntity: 'UserProfile',
      targetId: userId,
      payload: { ...dto },
      ipAddress,
    });

    return this.toResponse(updated);
  }

  async changePassword(userId: string, dto: ChangePasswordRequestDTO, ipAddress = 'internal'): Promise<void> {
    if (this.options.allowLocalLogin === false) {
      throw new LocalAuthDisabledException();
    }

    const user = await this.repository.findById(userId);
    if (!user) throw new ResourceNotFoundException('Usuario no encontrado.');

    if (!user.passwordHash) {
      throw new BadRequestException('Esta cuenta inicia sesión con Microsoft y no tiene contraseña local.');
    }

    const isValid = await this.passwordHasher.verify(user.passwordHash, dto.currentPassword);
    if (!isValid) {
      throw new UnauthorizedException('La contraseña actual es incorrecta.');
    }

    const newHash = await this.passwordHasher.hash(dto.newPassword);
    await this.repository.updatePassword(userId, newHash);

    await this.repository.logAudit({
      actorId: userId,
      action: 'USER_PASSWORD_CHANGED',
      targetEntity: 'User',
      targetId: userId,
      payload: {},
      ipAddress,
    });
  }

  async exportUserData(userId: string, ipAddress = 'internal'): Promise<UserDataExportResponseDTO> {
    return this.repository.exportSelfPersonalData({
      userId,
      ipAddress,
      buildExport: (user) => ({
        user: this.toResponse(user),
        exportTimestamp: new Date().toISOString(),
        formatVersion: '1.0.0 (ISO/IEC 25010 & Ley 1581 de 2012)',
        habeasDataNotice:
          'Copia formal de sus datos personales bajo el ejercicio de sus derechos ARCO y regulación de Habeas Data en ECI-MyCampus.',
      }),
    });
  }

  async exportUserDataByAdmin(
    targetUserId: string,
    query: AdminDataExportQueryDTO,
    actor: UsersAdminActor,
    ipAddress = 'internal',
  ): Promise<AdminUserDataExportResponseDTO> {
    const actorId = resolveAdminActorId(actor);
    return this.repository.exportAdminPersonalData({
      targetUserId,
      actorId,
      ticketReference: query.ticketReference,
      ipAddress,
      buildExport: (data) => {
        const user = data.user;
        return {
          profile: {
            id: user.id!,
            email: user.email,
            affiliation: user.affiliation,
            permissions: [...user.capabilities],
            role: user.role,
            isActive: user.isActive,
            isEmailVerified: user.isEmailVerified,
            fullName: user.fullName,
            facultyId: user.facultyId,
            academicProgram: user.profile?.academicProgram ?? null,
            semester: user.profile?.semester ?? null,
            interests: user.profile?.interests ?? [],
            avatarUrl: user.profile?.avatarUrl ?? null,
            useMicrosoftPhoto: user.profile?.useMicrosoftPhoto ?? true,
            emailReminders: user.profile?.emailReminders ?? true,
            isAuthorizedOrganizer: user.isAuthorizedOrganizer,
            lastLoginAt: user.lastLoginAt ? user.lastLoginAt.toISOString() : null,
            createdAt: (user.createdAt ?? new Date()).toISOString(),
          },
          consent: {
            habeasDataAcceptedAt: (user.profile?.habeasDataAcceptedAt ?? new Date()).toISOString(),
            dataConsentVersion: user.profile?.dataConsentVersion ?? null,
            dataConsentAt: user.profile?.dataConsentAt ? user.profile.dataConsentAt.toISOString() : null,
          },
          registrations: data.registrations.map((reg) => ({
            id: reg.id,
            eventId: reg.eventId,
            eventTitle: reg.eventTitle,
            status: reg.status,
            registeredAt: reg.registeredAt.toISOString(),
            cancelledAt: reg.cancelledAt ? reg.cancelledAt.toISOString() : null,
          })),
          checkins: data.registrations
            .filter((reg) => reg.status === 'ASISTIO')
            .map((reg) => ({
              registrationId: reg.id,
              eventId: reg.eventId,
              eventTitle: reg.eventTitle,
              registeredAt: reg.registeredAt.toISOString(),
              eventStartTime: reg.eventStartTime.toISOString(),
            })),
          favorites: data.favorites.map((fav) => ({
            id: fav.id,
            eventId: fav.eventId,
            eventTitle: fav.eventTitle,
            createdAt: fav.createdAt.toISOString(),
          })),
          questions: data.questions.map((q) => ({
            id: q.id,
            eventId: q.eventId,
            eventTitle: q.eventTitle,
            question: q.question,
            // Redact accidental third-party emails in organizer-authored answers (`MC-RN-031`).
            answer: q.answer !== null ? sanitizeThirdPartyEmails(q.answer, user.email) : null,
            answeredAt: q.answeredAt ? q.answeredAt.toISOString() : null,
            isPublic: q.isPublic,
            createdAt: q.createdAt.toISOString(),
          })),
          reportsCreated: data.reportsCreated.map((rep) => ({
            id: rep.id,
            eventId: rep.eventId,
            eventTitle: rep.eventTitle,
            reason: rep.reason,
            description: rep.description,
            status: rep.status,
            // Third-party moderator resolution notes are omitted to prevent moderator/target PII leakage.
            resolutionNotes: null,
            createdAt: rep.createdAt.toISOString(),
            reviewedAt: rep.reviewedAt ? rep.reviewedAt.toISOString() : null,
          })),
          notifications: data.notifications.map((n) => ({
            id: n.id,
            title: sanitizeThirdPartyEmails(n.title, user.email),
            message: sanitizeThirdPartyEmails(n.message, user.email),
            type: n.type,
            isRead: n.isRead,
            readAt: n.readAt ? n.readAt.toISOString() : null,
            linkUrl: sanitizeExportLinkUrl(n.linkUrl, user.email),
            createdAt: n.createdAt.toISOString(),
          })),
          exportTimestamp: new Date().toISOString(),
          formatVersion: '1.0.0 (ISO/IEC 25010 & Ley 1581 de 2012)',
          habeasDataNotice:
            'Copia formal de datos personales generada por administración bajo la Ley 1581 de 2012 (Art. 14). Excluye credenciales e información de terceros.',
        };
      },
    });
  }

  async anonymizeUserByAdmin(
    targetUserId: string,
    dto: AnonymizeUserRequestDTO,
    actor: UsersAdminActor,
    ipAddress = 'internal',
  ): Promise<AnonymizeUserResponseDTO> {
    const actorId = resolveAdminActorId(actor);
    const result = await this.repository.anonymizeUserByAdmin({
      targetUserId,
      actorId,
      requestReference: dto.requestReference,
      reason: dto.reason,
      transferOrganizerToId: dto.transferOrganizerToId,
      ipAddress,
    });

    this.logger.info(
      {
        actorId,
        targetUserId,
        canceledRegistrationsCount: result.canceledRegistrationsCount,
        handledEventsCount: result.handledEventsCount,
      },
      'User account anonymized by administrator (ARCO)',
    );

    return {
      anonymizedUserId: result.anonymizedUserId,
      anonymizedAt: result.anonymizedAt.toISOString(),
      canceledRegistrationsCount: result.canceledRegistrationsCount,
      handledEventsCount: result.handledEventsCount,
    };
  }

  async listUsers(query: AdminUsersQueryDTO, actor: UsersAdminActor): Promise<PaginatedUsersResponseDTO> {
    assertHasCapability(actor, ADMIN_ONLY_FORBIDDEN_MESSAGE, 'ADMINISTRADOR');
    const result = await this.repository.findPaginated({
      q: query.q,
      role: query.role,
      permission: query.permission,
      isActive: query.isActive,
      facultyId: query.facultyId,
      page: query.page,
      limit: query.limit,
    });

    return {
      items: result.items.map((u) => this.toResponse(u)),
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
    };
  }

  async getUserById(userId: string, actor: UsersAdminActor): Promise<UserDetailResponseDTO> {
    assertHasCapability(actor, ADMIN_ONLY_FORBIDDEN_MESSAGE, 'ADMINISTRADOR');
    const user = await this.repository.findById(userId);
    if (!user) throw new ResourceNotFoundException('Usuario no encontrado.');
    return this.toResponse(user);
  }

  async getUserPermissions(userId: string, actor: UsersAdminActor): Promise<UserPermissionsResponseDTO> {
    assertHasCapability(actor, ADMIN_ONLY_FORBIDDEN_MESSAGE, 'ADMINISTRADOR');
    const user = await this.repository.findById(userId);
    if (!user) throw new ResourceNotFoundException('Persona no encontrada.');
    return this.toPermissionsResponse(user);
  }

  async updateUserPermissions(
    userId: string,
    dto: UpdateUserPermissionsRequestDTO,
    actor: UsersAdminActor,
    ipAddress = 'internal',
  ): Promise<UpdateUserPermissionsResponseDTO> {
    const actorId = resolveAdminActorId(actor);
    const { user, sessionsRevoked } = await this.repository.updatePermissions({
      userId,
      permissions: dto.permissions,
      actorId,
      ipAddress,
    });

    return {
      ...this.toPermissionsResponse(user),
      sessionsRevoked,
    };
  }

  async updateUserRole(
    userId: string,
    dto: UpdateUserRoleRequestDTO,
    actor: UsersAdminActor,
    ipAddress = 'internal',
  ): Promise<UserDetailResponseDTO> {
    const actorId = resolveAdminActorId(actor);
    const user = await this.repository.findById(userId);
    if (!user) throw new ResourceNotFoundException('Usuario no encontrado.');

    const updated = await this.repository.updateRole(userId, dto.role, actorId);

    await this.repository.logAudit({
      actorId,
      action: 'ADMIN_ROLE_UPDATED',
      targetEntity: 'User',
      targetId: userId,
      payload: { previousRole: user.role, newRole: updated.role, permissions: updated.capabilities },
      ipAddress,
    });

    return this.toResponse(updated);
  }

  async updateUserStatus(
    userId: string,
    dto: UpdateUserStatusRequestDTO,
    actor: UsersAdminActor,
    ipAddress = 'internal',
  ): Promise<UserDetailResponseDTO> {
    const actorId = resolveAdminActorId(actor);
    const user = await this.repository.findById(userId);
    if (!user) throw new ResourceNotFoundException('Usuario no encontrado.');

    const updated = await this.repository.updateStatus(userId, dto.isActive, actorId);

    let cleanupDetails: Record<string, unknown> = {};
    if (!dto.isActive) {
      const { cancelledEvents, cancelledRegistrations } =
        await this.repository.cleanupSuspendedUserActivities(userId);
      cleanupDetails = { cancelledEvents, cancelledRegistrations, reason: dto.reason };
      this.logger.info(
        { userId, cancelledEvents, cancelledRegistrations },
        'Saneamiento de actividades por suspensión de usuario ejecutado (RN-022)',
      );
    }

    await this.repository.logAudit({
      actorId,
      action: dto.isActive ? 'ADMIN_USER_ACTIVATED' : 'ADMIN_USER_SUSPENDED',
      targetEntity: 'User',
      targetId: userId,
      payload: { isActive: dto.isActive, ...cleanupDetails },
      ipAddress,
    });

    return this.toResponse(updated);
  }

  async updateOrganizerStatus(
    userId: string,
    dto: UpdateOrganizerStatusRequestDTO,
    actor: UsersAdminActor,
    ipAddress = 'internal',
  ): Promise<UserDetailResponseDTO> {
    const actorId = resolveAdminActorId(actor);
    const user = await this.repository.findById(userId);
    if (!user) throw new ResourceNotFoundException('Usuario no encontrado.');

    const updated = await this.repository.updateOrganizerStatus(userId, dto.isAuthorizedOrganizer, actorId);

    await this.repository.logAudit({
      actorId,
      action: 'ADMIN_ORGANIZER_STATUS_UPDATED',
      targetEntity: 'User',
      targetId: userId,
      payload: {
        isAuthorizedOrganizer: updated.isAuthorizedOrganizer,
        permissions: updated.capabilities,
      },
      ipAddress,
    });

    return this.toResponse(updated);
  }
}

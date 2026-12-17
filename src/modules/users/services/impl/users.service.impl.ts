import { buildOrganizerDeactivatedAlertDrafts } from '../../../../shared/application/event-notification-payloads';
import {
  generateSafeImageObjectKey,
  MAX_PROFILE_PHOTO_BYTES,
  type BlobContainerKind,
  type BlobStoragePort,
} from '../../../../shared/application/blob-storage';
import type { ImageProcessorPort } from '../../../../shared/application/image-processor';
import type {
  INotificationUserLifecyclePort,
  ITransactionalOutboxWriter,
} from '../../../../shared/application/outbox';
import type { IUnitOfWork, TransactionContext } from '../../../../shared/application/unit-of-work';
import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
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
import {
  sanitizeAuditTicketReference,
  sanitizeExportLinkUrl,
  sanitizeThirdPartyPii,
  scrubOutboxRecordForAnonymization,
} from '../../models/domain/arco-privacy';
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
import type {
  IUsersService,
  MediaBlobCleanupSummary,
  ReconcileMediaCleanupsOptions,
  UploadProfilePhotoInput,
  UsersAdminActor,
} from '../users.service';

export interface IPasswordHasher {
  hash(password: string): Promise<string>;
  verify(hash: string, plain: string): Promise<boolean>;
}

export interface UsersServiceOptions {
  allowLocalLogin?: boolean;
  unitOfWork?: IUnitOfWork;
  outboxWriter?: ITransactionalOutboxWriter;
  notificationLifecyclePort?: INotificationUserLifecyclePort;
  imageProcessor?: ImageProcessorPort;
  blobStorage?: BlobStoragePort;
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

  private async cleanupManagedBlobWithTraceability(params: {
    container: BlobContainerKind;
    objectKey: string;
    sourceOperation: 'replace_avatar' | 'delete_avatar' | 'rollback_compensation';
    actorId: string;
    ipAddress: string;
  }): Promise<boolean> {
    if (!this.options.blobStorage) {
      return false;
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await this.options.blobStorage.delete(params.container, params.objectKey);
        return true;
      } catch (error) {
        lastError = error;
      }
    }

    const errorName = lastError instanceof Error ? lastError.name : 'UnknownError';
    this.logger.warn(
      {
        container: params.container,
        objectKey: params.objectKey,
        sourceOperation: params.sourceOperation,
        errorName,
      },
      'Deferred cleanup of media blob failed after retries; recording pending audit marker',
    );

    await this.repository
      .logAudit({
        actorId: params.actorId,
        action: 'MEDIA_BLOB_CLEANUP_PENDING',
        targetEntity: 'MediaBlob',
        targetId: `${params.container}/${params.objectKey}`,
        payload: {
          container: params.container,
          objectKey: params.objectKey,
          sourceOperation: params.sourceOperation,
          errorName,
          recoverable: true,
        },
        ipAddress: params.ipAddress,
      })
      .catch((auditError) => {
        this.logger.warn(
          {
            container: params.container,
            objectKey: params.objectKey,
            errorName: auditError instanceof Error ? auditError.name : 'UnknownError',
          },
          'Failed to persist MEDIA_BLOB_CLEANUP_PENDING audit marker',
        );
      });

    return false;
  }

  async uploadProfilePhoto(
    userId: string,
    input: UploadProfilePhotoInput,
    ipAddress = 'internal',
  ): Promise<UserDetailResponseDTO> {
    if (!this.options.imageProcessor || !this.options.blobStorage) {
      throw new BadGatewayException('El almacenamiento de fotos de perfil no está configurado.');
    }

    const existingUser = await this.repository.findById(userId);
    if (!existingUser) {
      throw new ResourceNotFoundException('Usuario no encontrado.');
    }
    if (!existingUser.isActive) {
      throw new ForbiddenException('La cuenta de usuario se encuentra inactiva.');
    }

    const processed = await this.options.imageProcessor.process(input.buffer, {
      maxBytes: MAX_PROFILE_PHOTO_BYTES,
      declaredMimeType: input.declaredMimeType,
    });

    const objectKey = generateSafeImageObjectKey(processed.mimeType);
    const uploaded = await this.options.blobStorage.upload({
      container: 'avatars',
      objectKey,
      data: processed.buffer,
      contentType: processed.mimeType,
    });

    let updated: User;
    let authoritativePreviousUrl: string | null;
    try {
      const persistUpdate = async (tx?: TransactionContext): Promise<{ user: User; previousAvatarUrl: string | null }> => {
        const result = await this.repository.updateProfileAvatar(
          userId,
          { avatarUrl: uploaded.url, useMicrosoftPhoto: false },
          tx,
        );
        await this.repository.logAudit(
          {
            actorId: userId,
            action: 'USER_PROFILE_PHOTO_UPDATED',
            targetEntity: 'UserProfile',
            targetId: userId,
            payload: {
              mimeType: processed.mimeType,
              sizeBytes: processed.sizeBytes,
              width: processed.width,
              height: processed.height,
            },
            ipAddress,
          },
          tx,
        );
        return result;
      };

      const persisted = this.options.unitOfWork
        ? await this.options.unitOfWork.execute(persistUpdate)
        : await persistUpdate();
      updated = persisted.user;
      authoritativePreviousUrl = persisted.previousAvatarUrl;
    } catch (dbError) {
      await this.cleanupManagedBlobWithTraceability({
        container: uploaded.container,
        objectKey: uploaded.objectKey,
        sourceOperation: 'rollback_compensation',
        actorId: userId,
        ipAddress,
      });
      throw dbError;
    }

    const previousManagedBlob = this.options.blobStorage.resolveManagedObject(authoritativePreviousUrl);
    if (
      previousManagedBlob &&
      (previousManagedBlob.container !== uploaded.container || previousManagedBlob.objectKey !== uploaded.objectKey)
    ) {
      await this.cleanupManagedBlobWithTraceability({
        container: previousManagedBlob.container,
        objectKey: previousManagedBlob.objectKey,
        sourceOperation: 'replace_avatar',
        actorId: userId,
        ipAddress,
      });
    }

    return this.toResponse(updated);
  }

  async deleteProfilePhoto(userId: string, ipAddress = 'internal'): Promise<void> {
    const existingUser = await this.repository.findById(userId);
    if (!existingUser) {
      throw new ResourceNotFoundException('Usuario no encontrado.');
    }
    if (!existingUser.isActive) {
      throw new ForbiddenException('La cuenta de usuario se encuentra inactiva.');
    }

    const persistDelete = async (tx?: TransactionContext): Promise<string | null> => {
      const result = await this.repository.updateProfileAvatar(userId, { avatarUrl: null }, tx);
      const hadManagedBlob = Boolean(this.options.blobStorage?.resolveManagedObject(result.previousAvatarUrl));
      await this.repository.logAudit(
        {
          actorId: userId,
          action: 'USER_PROFILE_PHOTO_DELETED',
          targetEntity: 'UserProfile',
          targetId: userId,
          payload: { hadManagedBlob },
          ipAddress,
        },
        tx,
      );
      return result.previousAvatarUrl;
    };

    const authoritativePreviousUrl = this.options.unitOfWork
      ? await this.options.unitOfWork.execute(persistDelete)
      : await persistDelete();

    const previousManagedBlob = this.options.blobStorage?.resolveManagedObject(authoritativePreviousUrl) ?? null;
    if (previousManagedBlob && this.options.blobStorage) {
      await this.cleanupManagedBlobWithTraceability({
        container: previousManagedBlob.container,
        objectKey: previousManagedBlob.objectKey,
        sourceOperation: 'delete_avatar',
        actorId: userId,
        ipAddress,
      });
    }
  }

  async reconcilePendingMediaCleanups(
    limit = 20,
    options: ReconcileMediaCleanupsOptions = {},
  ): Promise<MediaBlobCleanupSummary> {
    if (!this.options.blobStorage) {
      return { scannedCount: 0, cleanedCount: 0, remainingFailedCount: 0, completed: true };
    }

    if (options.stopSignal?.aborted || options.signal?.aborted) {
      return {
        scannedCount: 0,
        cleanedCount: 0,
        remainingFailedCount: 0,
        completed: false,
        interruptedReason: 'aborted',
      };
    }

    const batchLimit = Math.max(1, Math.min(limit, 100));
    const pending = await this.repository.findPendingMediaBlobCleanups(batchLimit);
    const scannedCount = pending.length;
    if (scannedCount === 0) {
      return { scannedCount: 0, cleanedCount: 0, remainingFailedCount: 0, completed: true };
    }

    const nowMs = options.clock ?? (() => Date.now());
    const leaseDurationMs = Math.max(100, options.leaseDurationMs ?? 60_000);
    const renewIntervalMs = Math.max(10, Math.floor(leaseDurationMs / 3));

    const leaseLostAbortController = new AbortController();
    const combinedAbortController = new AbortController();

    const forwardExternalAbort = () => {
      combinedAbortController.abort(options.signal?.reason ?? new Error('Media cleanup aborted'));
    };
    const forwardLeaseLostAbort = () => {
      combinedAbortController.abort(leaseLostAbortController.signal.reason ?? new Error('Media cleanup lease lost'));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        forwardExternalAbort();
      } else {
        options.signal.addEventListener('abort', forwardExternalAbort, { once: true });
      }
    }
    leaseLostAbortController.signal.addEventListener('abort', forwardLeaseLostAbort, { once: true });

    let leaseLost = false;
    let lastLeaseRenewedAtMs = nowMs();
    let renewalInFlight: Promise<boolean> | null = null;

    const tryRenewLease = async (): Promise<boolean> => {
      if (leaseLost) return false;
      if (!options.renewLease) return true;
      if (renewalInFlight) return renewalInFlight;

      const attempt = (async () => {
        try {
          const renewed = await options.renewLease!();
          if (!renewed) {
            leaseLost = true;
            leaseLostAbortController.abort(new Error('Media cleanup lease lost'));
            return false;
          }
          lastLeaseRenewedAtMs = nowMs();
          return true;
        } catch (leaseError) {
          leaseLost = true;
          leaseLostAbortController.abort(
            leaseError instanceof Error ? leaseError : new Error('Media cleanup lease renewal failed'),
          );
          return false;
        }
      })();

      renewalInFlight = attempt;
      try {
        return await attempt;
      } finally {
        if (renewalInFlight === attempt) {
          renewalInFlight = null;
        }
      }
    };

    const heartbeatTimer = options.renewLease
      ? setInterval(() => {
          if (leaseLost || options.stopSignal?.aborted || options.signal?.aborted) {
            return;
          }
          void tryRenewLease();
        }, renewIntervalMs)
      : null;
    heartbeatTimer?.unref?.();

    let cleanedCount = 0;
    let remainingFailedCount = 0;
    let interruptedReason: 'aborted' | 'lease_lost' | undefined;

    try {

      for (const item of pending) {
        if (renewalInFlight) {
          await renewalInFlight;
        }

        if (leaseLost) {
          interruptedReason = 'lease_lost';
          break;
        }

        if (options.stopSignal?.aborted || options.signal?.aborted) {
          interruptedReason = 'aborted';
          break;
        }

        if (options.renewLease && nowMs() - lastLeaseRenewedAtMs >= renewIntervalMs) {
          const renewed = await tryRenewLease();
          if (!renewed) {
            interruptedReason = 'lease_lost';
            break;
          }
        }

        try {
          const deleted = await this.options.blobStorage.delete(
            item.container,
            item.objectKey,
            combinedAbortController.signal,
          );

          if (leaseLost) {
            interruptedReason = 'lease_lost';
            break;
          }

          await this.repository.logAudit({
            actorId: null,
            action: 'MEDIA_BLOB_CLEANUP_COMPLETED',
            targetEntity: 'MediaBlob',
            targetId: item.targetId,
            payload: {
              container: item.container,
              objectKey: item.objectKey,
              sourceOperation: item.sourceOperation,
              existedInStorage: deleted,
            },
            ipAddress: 'internal',
          });
          cleanedCount += 1;
        } catch (error) {
          if (leaseLost) {
            interruptedReason = 'lease_lost';
            break;
          }
          if (options.stopSignal?.aborted || options.signal?.aborted) {
            interruptedReason = 'aborted';
            break;
          }
          remainingFailedCount += 1;
          this.logger.warn(
            {
              container: item.container,
              objectKey: item.objectKey,
              errorName: error instanceof Error ? error.name : 'UnknownError',
            },
            'Pending media blob cleanup retry failed; item remains recoverable',
          );
        }
      }
    } finally {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
      const pendingRenewal = renewalInFlight as Promise<boolean> | null;
      if (pendingRenewal) {
        await pendingRenewal.catch(() => false);
      }
      options.signal?.removeEventListener('abort', forwardExternalAbort);
      leaseLostAbortController.signal.removeEventListener('abort', forwardLeaseLostAbort);
    }

    if (!interruptedReason && leaseLost) {
      interruptedReason = 'lease_lost';
    }

    return {
      scannedCount,
      cleanedCount,
      remainingFailedCount,
      completed: interruptedReason === undefined,
      ...(interruptedReason ? { interruptedReason } : {}),
    };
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
    const safeTicketReference = sanitizeAuditTicketReference(query.ticketReference);
    if (this.options.unitOfWork && this.options.notificationLifecyclePort) {
      const lifecyclePort = this.options.notificationLifecyclePort;
      return this.options.unitOfWork.execute(
        async (tx) => {
          const notifications = await lifecyclePort.findUserNotificationsForExport(targetUserId, tx);
          return this.repository.exportAdminPersonalData(
            {
              targetUserId,
              actorId,
              ticketReference: safeTicketReference,
              ipAddress,
              notificationsOverride: notifications,
              buildExport: (data) => {
                const { user } = data;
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
                    // Redact accidental third-party PII/identifiers in organizer-authored answers (`MC-RN-031`).
                    answer: q.answer !== null ? sanitizeThirdPartyPii(q.answer, user.email, user.id) : null,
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
                    title: sanitizeThirdPartyPii(n.title, user.email, user.id),
                    message: sanitizeThirdPartyPii(n.message, user.email, user.id),
                    type: n.type,
                    isRead: n.isRead,
                    readAt: n.readAt ? n.readAt.toISOString() : null,
                    linkUrl: sanitizeExportLinkUrl(n.linkUrl, user.email, user.id),
                    createdAt: n.createdAt.toISOString(),
                  })),
                  exportTimestamp: new Date().toISOString(),
                  formatVersion: '1.0.0 (ISO/IEC 25010 & Ley 1581 de 2012)',
                  habeasDataNotice:
                    'Copia formal de datos personales generada por administración bajo la Ley 1581 de 2012 (Art. 14). Excluye credenciales e información de terceros.',
                };
              },
            },
            tx,
          );
        },
        { isolationLevel: 'RepeatableRead' },
      );
    }

    return this.repository.exportAdminPersonalData({
      targetUserId,
      actorId,
      ticketReference: safeTicketReference,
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
            // Redact accidental third-party PII/identifiers in organizer-authored answers (`MC-RN-031`).
            answer: q.answer !== null ? sanitizeThirdPartyPii(q.answer, user.email, user.id) : null,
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
            title: sanitizeThirdPartyPii(n.title, user.email, user.id),
            message: sanitizeThirdPartyPii(n.message, user.email, user.id),
            type: n.type,
            isRead: n.isRead,
            readAt: n.readAt ? n.readAt.toISOString() : null,
            linkUrl: sanitizeExportLinkUrl(n.linkUrl, user.email, user.id),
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
    const result =
      this.options.unitOfWork && this.options.notificationLifecyclePort
        ? await this.options.unitOfWork.execute(async (tx) => {
            const lifecyclePort = this.options.notificationLifecyclePort!;
            const anonymized = await this.repository.anonymizeUserByAdmin(
              {
                targetUserId,
                actorId,
                requestReference: dto.requestReference,
                reason: dto.reason,
                transferOrganizerToId: dto.transferOrganizerToId,
                ipAddress,
                skipAudit: true,
              },
              tx,
            );

            if (anonymized.identityMatchers) {
              const matchers = anonymized.identityMatchers;
              await lifecyclePort.scrubAndDeleteUserNotificationsInTx(tx, targetUserId, (row) =>
                scrubOutboxRecordForAnonymization(row, matchers),
              );
            }

            const safeRequestReference = sanitizeAuditTicketReference(dto.requestReference) ?? dto.requestReference;
            await this.repository.logAudit(
              {
                actorId,
                action: 'USER_ANONYMIZED',
                targetEntity: 'User',
                targetId: targetUserId,
                payload: {
                  requestReference: safeRequestReference,
                  reasonProvided: true,
                  reasonLength: dto.reason.length,
                  canceledRegistrationsCount: anonymized.canceledRegistrationsCount,
                  handledEventsCount: anonymized.handledEventsCount,
                  ...(dto.transferOrganizerToId ? { transferOrganizerToId: dto.transferOrganizerToId } : {}),
                },
                ipAddress,
              },
              tx,
            );

            return anonymized;
          })
        : await this.repository.anonymizeUserByAdmin({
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
    const trimmedReason = typeof dto.reason === 'string' ? dto.reason.trim() : '';

    if (!dto.isActive && (trimmedReason.length < 5 || trimmedReason.length > 300)) {
      throw new BadRequestException(
        'Se requiere un motivo de entre 5 y 300 caracteres para desactivar la cuenta.',
      );
    }
    if (dto.isActive && trimmedReason.length > 0 && (trimmedReason.length < 5 || trimmedReason.length > 300)) {
      throw new BadRequestException('El motivo debe tener entre 5 y 300 caracteres.');
    }

    const result =
      this.options.unitOfWork && this.options.outboxWriter
        ? await this.options.unitOfWork.execute(async (tx) => {
            const outboxWriter = this.options.outboxWriter!;
            const outcome = await this.repository.updateStatus(
              {
                userId,
                isActive: dto.isActive,
                reason: trimmedReason || undefined,
                actorId,
                ipAddress,
                skipAudit: true,
              },
              tx,
            );

            let priorityAlertsCreated = 0;
            if (outcome.revertedEventsDetail?.length && outcome.alertRecipients?.length) {
              const drafts = buildOrganizerDeactivatedAlertDrafts({
                deactivatedUserId: userId,
                tokenVersion: outcome.updatedTokenVersion ?? outcome.user.tokenVersion,
                revertedEvents: outcome.revertedEventsDetail,
                recipients: outcome.alertRecipients,
              });
              if (drafts.length > 0) {
                await outboxWriter.enqueueBatch(tx, drafts);
                priorityAlertsCreated = drafts.length;
              }
            }

            await this.repository.logAudit(
              {
                actorId,
                action: dto.isActive ? 'ADMIN_USER_ACTIVATED' : 'ADMIN_USER_SUSPENDED',
                targetEntity: 'User',
                targetId: userId,
                payload: {
                  isActive: dto.isActive,
                  ...(trimmedReason ? { reason: trimmedReason } : {}),
                  ...(!dto.isActive
                    ? {
                        cancelledEvents: outcome.cancelledPendingEvents,
                        revertedEvents: outcome.revertedPublishedEvents,
                        cancelledRegistrations: outcome.cancelledRegistrations,
                        priorityAlertsCreated,
                      }
                    : {}),
                },
                ipAddress,
              },
              tx,
            );

            return { ...outcome, priorityAlertsCreated };
          })
        : await this.repository.updateStatus({
            userId,
            isActive: dto.isActive,
            reason: trimmedReason || undefined,
            actorId,
            ipAddress,
          });

    if (!dto.isActive) {
      this.logger.info(
        {
          userId,
          cancelledEvents: result.cancelledPendingEvents,
          revertedEvents: result.revertedPublishedEvents,
          cancelledRegistrations: result.cancelledRegistrations,
          priorityAlertsCreated: result.priorityAlertsCreated,
        },
        'Saneamiento de actividades por suspensión de usuario ejecutado (MC-RN-114)',
      );
    }

    return this.toResponse(result.user);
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

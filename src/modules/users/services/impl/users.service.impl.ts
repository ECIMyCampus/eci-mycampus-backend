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
import type {
  IUserProfileRepository,
  PendingMediaBlobCleanup,
} from '../../repositories/user-profile.repository';
import type {
  IUsersService,
  MediaBlobCleanupSummary,
  ReconcileMediaCleanupsOptions,
  UploadProfilePhotoInput,
  UsersAdminActor,
} from '../users.service';

const MAX_IN_MEMORY_FALLBACK_CLEANUPS = 500;

interface FallbackCapacityReservation {
  commit(entry: PendingMediaBlobCleanup): void;
  release(): void;
}

export type BlobCleanupTraceabilityOutcome =
  | { readonly status: 'deleted'; readonly durableAuditRecorded: boolean }
  | { readonly status: 'pending_persisted' }
  | { readonly status: 'queued_in_memory_fallback'; readonly storageError: unknown; readonly auditError: unknown };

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
  /**
   * Bounded volatile fallback queue populated strictly when BOTH Blob Storage deletion
   * and durable `MEDIA_BLOB_CLEANUP_PENDING` PostgreSQL persistence fail simultaneously
   * (e.g. during `rollback_compensation` when PostgreSQL rolled back and storage is also unreachable).
   *
   * Recovery guarantees and limitations:
   * - Normal `replace_avatar` / `delete_avatar` flows with `unitOfWork` persist `MEDIA_BLOB_CLEANUP_PENDING`
   *   atomically inside the same ACID transaction as `UserProfile.avatarUrl`, eliminating the post-commit
   *   traceability gap in PostgreSQL.
   * - Entries in `pendingInMemoryCleanups` are drained or promoted to durable PostgreSQL audit logs on the
   *   next `reconcilePendingMediaCleanups()` tick once either Storage or PostgreSQL recovers.
   * - Capacity reservation & backpressure: new media mutations reserve 1 slot synchronously before
   *   uploading a blob to Storage or performing non-transactional deletion (`size + reserved <= 500`).
   *   Existing pending entries are never evicted; when capacity is exhausted, new media operations fail
   *   fast with `BadGatewayException` (`502`) until `RECONCILE_MEDIA_CLEANUPS` drains or promotes entries.
   * - Limitation: if a process crashes/restarts while BOTH Storage and PostgreSQL remain simultaneously
   *   unavailable during a `rollback_compensation` double failure, volatile entries not yet promoted to
   *   PostgreSQL cannot survive process termination and require external container lifecycle/orphan sweep.
   */
  private readonly pendingInMemoryCleanups = new Map<string, PendingMediaBlobCleanup>();
  private reservedFallbackSlots = 0;

  constructor(
    private readonly repository: IUserProfileRepository,
    private readonly passwordHasher: IPasswordHasher,
    private readonly logger: AppLogger,
    private readonly options: UsersServiceOptions = {},
  ) {}

  getPendingInMemoryCleanupCount(): number {
    return this.pendingInMemoryCleanups.size;
  }

  getPendingInMemoryCleanupCapacity(): { size: number; reserved: number; max: number } {
    return {
      size: this.pendingInMemoryCleanups.size,
      reserved: this.reservedFallbackSlots,
      max: MAX_IN_MEMORY_FALLBACK_CLEANUPS,
    };
  }

  private acquireFallbackCapacityReservation(
    operation: 'upload_profile_photo' | 'delete_profile_photo',
  ): FallbackCapacityReservation {
    if (this.pendingInMemoryCleanups.size + this.reservedFallbackSlots >= MAX_IN_MEMORY_FALLBACK_CLEANUPS) {
      this.logger.error(
        {
          operation,
          pendingFallbackCount: this.pendingInMemoryCleanups.size,
          reservedFallbackSlots: this.reservedFallbackSlots,
          maxFallbackCapacity: MAX_IN_MEMORY_FALLBACK_CLEANUPS,
          backpressureActive: true,
        },
        'Rejecting media operation: in-memory cleanup fallback capacity exhausted; awaiting RECONCILE_MEDIA_CLEANUPS recovery',
      );
      throw new BadGatewayException(
        'El almacenamiento multimedia y el registro de limpieza están saturados temporalmente. Inténtalo de nuevo en unos instantes.',
      );
    }

    // Synchronous increment prevents concurrent async callers from over-committing the last slot.
    this.reservedFallbackSlots += 1;
    let settled = false;

    return {
      commit: (entry: PendingMediaBlobCleanup): void => {
        if (!settled) {
          settled = true;
          this.reservedFallbackSlots = Math.max(0, this.reservedFallbackSlots - 1);
        }
        this.storeInMemoryFallbackWithoutEviction(entry);
      },
      release: (): void => {
        if (!settled) {
          settled = true;
          this.reservedFallbackSlots = Math.max(0, this.reservedFallbackSlots - 1);
        }
      },
    };
  }

  private storeInMemoryFallbackWithoutEviction(entry: PendingMediaBlobCleanup): void {
    if (
      !this.pendingInMemoryCleanups.has(entry.targetId) &&
      this.pendingInMemoryCleanups.size + this.reservedFallbackSlots >= MAX_IN_MEMORY_FALLBACK_CLEANUPS
    ) {
      this.logger.error(
        {
          container: entry.container,
          objectKey: entry.objectKey,
          sourceOperation: entry.sourceOperation,
          pendingFallbackCount: this.pendingInMemoryCleanups.size,
          reservedFallbackSlots: this.reservedFallbackSlots,
          maxFallbackCapacity: MAX_IN_MEMORY_FALLBACK_CLEANUPS,
        },
        'Refusing to evict pending in-memory cleanup entry because capacity is saturated',
      );
      throw new BadGatewayException(
        'El almacenamiento multimedia y el registro de limpieza están saturados temporalmente. Inténtalo de nuevo en unos instantes.',
      );
    }
    this.pendingInMemoryCleanups.set(entry.targetId, entry);
  }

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
    if (
      dto.fullName === undefined &&
      dto.academicProgram === undefined &&
      dto.semester === undefined &&
      dto.interests === undefined &&
      dto.avatarUrl === undefined &&
      dto.useMicrosoftPhoto === undefined &&
      dto.emailReminders === undefined
    ) {
      throw new BadRequestException('Debes enviar al menos un campo para actualizar el perfil.');
    }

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

  private async recordPendingMediaCleanupMarker(params: {
    container: BlobContainerKind;
    objectKey: string;
    sourceOperation: 'replace_avatar' | 'delete_avatar' | 'rollback_compensation' | 'anonymize_user';
    actorId: string | null;
    ipAddress: string;
    errorName?: string;
    tx?: TransactionContext;
  }): Promise<void> {
    await this.repository.logAudit(
      {
        actorId: params.actorId,
        action: 'MEDIA_BLOB_CLEANUP_PENDING',
        targetEntity: 'MediaBlob',
        targetId: `${params.container}/${params.objectKey}`,
        payload: {
          container: params.container,
          objectKey: params.objectKey,
          sourceOperation: params.sourceOperation,
          ...(params.errorName ? { errorName: params.errorName } : {}),
          recoverable: true,
        },
        ipAddress: params.ipAddress,
      },
      params.tx,
    );
  }

  private async cleanupManagedBlobWithTraceability(params: {
    container: BlobContainerKind;
    objectKey: string;
    sourceOperation: 'replace_avatar' | 'delete_avatar' | 'rollback_compensation' | 'anonymize_user';
    actorId: string;
    ipAddress: string;
    hasDurablePendingInDb?: boolean;
    throwIfNoDurableTraceability?: boolean;
    fallbackReservation?: FallbackCapacityReservation;
  }): Promise<BlobCleanupTraceabilityOutcome> {
    if (!this.options.blobStorage) {
      return { status: 'deleted', durableAuditRecorded: true };
    }

    const targetId = `${params.container}/${params.objectKey}`;
    let lastStorageError: unknown;
    let deletedFromStorage = false;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await this.options.blobStorage.delete(params.container, params.objectKey);
        deletedFromStorage = true;
        break;
      } catch (error) {
        lastStorageError = error;
      }
    }

    if (deletedFromStorage) {
      if (!params.hasDurablePendingInDb) {
        return { status: 'deleted', durableAuditRecorded: true };
      }
      try {
        await this.repository.logAudit({
          actorId: null,
          action: 'MEDIA_BLOB_CLEANUP_COMPLETED',
          targetEntity: 'MediaBlob',
          targetId,
          payload: {
            container: params.container,
            objectKey: params.objectKey,
            sourceOperation: params.sourceOperation,
            existedInStorage: true,
          },
          ipAddress: 'internal',
        });
        return { status: 'deleted', durableAuditRecorded: true };
      } catch (completedAuditError) {
        // The physical blob is already deleted and the durable PENDING marker remains in PostgreSQL,
        // so RECONCILE_MEDIA_CLEANUPS will idempotently complete the audit marker on a subsequent tick.
        this.logger.warn(
          {
            container: params.container,
            objectKey: params.objectKey,
            sourceOperation: params.sourceOperation,
            errorName: completedAuditError instanceof Error ? completedAuditError.name : 'UnknownError',
            durablePendingRetained: true,
          },
          'Blob deleted from storage but MEDIA_BLOB_CLEANUP_COMPLETED audit write failed; durable PENDING marker retained for idempotent reconciliation',
        );
        return { status: 'deleted', durableAuditRecorded: false };
      }
    }

    const storageErrorName = lastStorageError instanceof Error ? lastStorageError.name : 'UnknownError';
    if (params.hasDurablePendingInDb) {
      this.logger.warn(
        {
          container: params.container,
          objectKey: params.objectKey,
          sourceOperation: params.sourceOperation,
          errorName: storageErrorName,
          durableCleanupPendingRecorded: true,
        },
        'Deferred cleanup of replaced/deleted media blob failed; durable MEDIA_BLOB_CLEANUP_PENDING already committed in PostgreSQL',
      );
      return { status: 'pending_persisted' };
    }

    try {
      await this.recordPendingMediaCleanupMarker({
        container: params.container,
        objectKey: params.objectKey,
        sourceOperation: params.sourceOperation,
        actorId: params.actorId,
        ipAddress: params.ipAddress,
        errorName: storageErrorName,
      });
      this.logger.warn(
        {
          container: params.container,
          objectKey: params.objectKey,
          sourceOperation: params.sourceOperation,
          errorName: storageErrorName,
          durableCleanupPendingRecorded: true,
        },
        'Deferred cleanup of media blob failed after retries; MEDIA_BLOB_CLEANUP_PENDING persisted for reconciliation',
      );
      return { status: 'pending_persisted' };
    } catch (auditError) {
      const auditErrorName = auditError instanceof Error ? auditError.name : 'UnknownError';
      this.logger.error(
        {
          container: params.container,
          objectKey: params.objectKey,
          sourceOperation: params.sourceOperation,
          storageErrorName,
          auditErrorName,
          traceabilityState: 'unpersisted_in_memory_fallback',
          recoverableOnRestart: false,
        },
        'CRITICAL: failed both media blob cleanup and PostgreSQL MEDIA_BLOB_CLEANUP_PENDING persistence; queued in volatile in-process fallback',
      );

      const fallbackEntry: PendingMediaBlobCleanup = {
        targetId,
        container: params.container,
        objectKey: params.objectKey,
        sourceOperation: params.sourceOperation,
        createdAt: new Date(),
      };
      if (params.fallbackReservation) {
        params.fallbackReservation.commit(fallbackEntry);
      } else {
        this.storeInMemoryFallbackWithoutEviction(fallbackEntry);
      }

      if (params.throwIfNoDurableTraceability !== false) {
        throw new BadGatewayException(
          'No fue posible eliminar la fotografía anterior ni registrar la limpieza pendiente en base de datos.',
        );
      }

      return {
        status: 'queued_in_memory_fallback',
        storageError: lastStorageError,
        auditError,
      };
    }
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

    const fallbackReservation = this.acquireFallbackCapacityReservation('upload_profile_photo');
    try {
      const objectKey = generateSafeImageObjectKey(processed.mimeType);
      const uploaded = await this.options.blobStorage.upload({
        container: 'avatars',
        objectKey,
        data: processed.buffer,
        contentType: processed.mimeType,
      });

      let updated: User;
      let authoritativePreviousUrl: string | null;
      let hasDurablePendingInDb: boolean;
      try {
        const persistUpdate = async (
          tx?: TransactionContext,
        ): Promise<{ user: User; previousAvatarUrl: string | null; durablePendingRecorded: boolean }> => {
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

          let durablePendingRecorded = false;
          const previousManaged = this.options.blobStorage!.resolveManagedObject(result.previousAvatarUrl);
          if (
            tx &&
            previousManaged &&
            (previousManaged.container !== uploaded.container || previousManaged.objectKey !== uploaded.objectKey)
          ) {
            await this.recordPendingMediaCleanupMarker({
              container: previousManaged.container,
              objectKey: previousManaged.objectKey,
              sourceOperation: 'replace_avatar',
              actorId: userId,
              ipAddress,
              tx,
            });
            durablePendingRecorded = true;
          }

          return { ...result, durablePendingRecorded };
        };

        const persisted = this.options.unitOfWork
          ? await this.options.unitOfWork.execute(persistUpdate)
          : await persistUpdate();
        updated = persisted.user;
        authoritativePreviousUrl = persisted.previousAvatarUrl;
        hasDurablePendingInDb = persisted.durablePendingRecorded;
      } catch (dbError) {
        await this.cleanupManagedBlobWithTraceability({
          container: uploaded.container,
          objectKey: uploaded.objectKey,
          sourceOperation: 'rollback_compensation',
          actorId: userId,
          ipAddress,
          throwIfNoDurableTraceability: false,
          fallbackReservation,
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
          hasDurablePendingInDb,
          throwIfNoDurableTraceability: !hasDurablePendingInDb,
          fallbackReservation,
        });
      }

      return this.toResponse(updated);
    } finally {
      fallbackReservation.release();
    }
  }

  async deleteProfilePhoto(userId: string, ipAddress = 'internal'): Promise<void> {
    const existingUser = await this.repository.findById(userId);
    if (!existingUser) {
      throw new ResourceNotFoundException('Usuario no encontrado.');
    }
    if (!existingUser.isActive) {
      throw new ForbiddenException('La cuenta de usuario se encuentra inactiva.');
    }

    const persistDelete = async (
      tx?: TransactionContext,
    ): Promise<{ previousAvatarUrl: string | null; durablePendingRecorded: boolean }> => {
      const result = await this.repository.updateProfileAvatar(userId, { avatarUrl: null }, tx);
      const previousManaged = this.options.blobStorage?.resolveManagedObject(result.previousAvatarUrl) ?? null;
      await this.repository.logAudit(
        {
          actorId: userId,
          action: 'USER_PROFILE_PHOTO_DELETED',
          targetEntity: 'UserProfile',
          targetId: userId,
          payload: { hadManagedBlob: Boolean(previousManaged) },
          ipAddress,
        },
        tx,
      );

      let durablePendingRecorded = false;
      if (tx && previousManaged) {
        await this.recordPendingMediaCleanupMarker({
          container: previousManaged.container,
          objectKey: previousManaged.objectKey,
          sourceOperation: 'delete_avatar',
          actorId: userId,
          ipAddress,
          tx,
        });
        durablePendingRecorded = true;
      }

      return { previousAvatarUrl: result.previousAvatarUrl, durablePendingRecorded };
    };

    const fallbackReservation =
      !this.options.unitOfWork && this.options.blobStorage
        ? this.acquireFallbackCapacityReservation('delete_profile_photo')
        : null;
    try {
      const persistedDelete = this.options.unitOfWork
        ? await this.options.unitOfWork.execute(persistDelete)
        : await persistDelete();

      const previousManagedBlob =
        this.options.blobStorage?.resolveManagedObject(persistedDelete.previousAvatarUrl) ?? null;
      if (previousManagedBlob && this.options.blobStorage) {
        await this.cleanupManagedBlobWithTraceability({
          container: previousManagedBlob.container,
          objectKey: previousManagedBlob.objectKey,
          sourceOperation: 'delete_avatar',
          actorId: userId,
          ipAddress,
          hasDurablePendingInDb: persistedDelete.durablePendingRecorded,
          throwIfNoDurableTraceability: !persistedDelete.durablePendingRecorded,
          fallbackReservation: fallbackReservation ?? undefined,
        });
      }
    } finally {
      fallbackReservation?.release();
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
    const inMemoryPending = [...this.pendingInMemoryCleanups.values()].slice(0, batchLimit);
    let dbPending: PendingMediaBlobCleanup[] = [];
    try {
      dbPending = await this.repository.findPendingMediaBlobCleanups(batchLimit);
    } catch (error) {
      if (inMemoryPending.length === 0) {
        throw error;
      }
      this.logger.warn(
        {
          inMemoryPendingCount: inMemoryPending.length,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        },
        'PostgreSQL pending media cleanup query failed; processing volatile in-memory fallback entries',
      );
    }

    const dbByTarget = new Map(dbPending.map((entry) => [entry.targetId, entry]));
    const queueByTarget = new Map<
      string,
      { item: PendingMediaBlobCleanup; fromInMemoryFallback: boolean }
    >();
    // Prioritize volatile fallback entries first so PostgreSQL backlogs never starve
    // backpressure recovery or extend process-restart exposure.
    for (const entry of inMemoryPending) {
      if (queueByTarget.size >= batchLimit) break;
      const durableEntry = dbByTarget.get(entry.targetId);
      if (durableEntry) {
        queueByTarget.set(entry.targetId, { item: durableEntry, fromInMemoryFallback: false });
        // Durable PENDING entry already exists in PostgreSQL, so the volatile copy can be cleared.
        this.pendingInMemoryCleanups.delete(entry.targetId);
      } else {
        queueByTarget.set(entry.targetId, { item: entry, fromInMemoryFallback: true });
      }
    }
    for (const entry of dbPending) {
      if (queueByTarget.size >= batchLimit) break;
      if (!queueByTarget.has(entry.targetId)) {
        queueByTarget.set(entry.targetId, { item: entry, fromInMemoryFallback: false });
      }
    }

    const queue = [...queueByTarget.values()];
    const scannedCount = queue.length;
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

      for (const { item, fromInMemoryFallback } of queue) {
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

          if (fromInMemoryFallback) {
            this.pendingInMemoryCleanups.delete(item.targetId);
            try {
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
                  recoveredFromInMemoryFallback: true,
                },
                ipAddress: 'internal',
              });
            } catch (auditError) {
              this.logger.warn(
                {
                  container: item.container,
                  objectKey: item.objectKey,
                  sourceOperation: item.sourceOperation,
                  errorName: auditError instanceof Error ? auditError.name : 'UnknownError',
                },
                'Deleted volatile fallback media blob from storage, but audit log failed; physical blob is already removed',
              );
            }
          } else {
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
          }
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
          const errorName = error instanceof Error ? error.name : 'UnknownError';
          if (fromInMemoryFallback) {
            const sourceOperation =
              item.sourceOperation === 'replace_avatar' ||
              item.sourceOperation === 'delete_avatar' ||
              item.sourceOperation === 'rollback_compensation' ||
              item.sourceOperation === 'anonymize_user'
                ? item.sourceOperation
                : 'rollback_compensation';
            try {
              await this.recordPendingMediaCleanupMarker({
                container: item.container,
                objectKey: item.objectKey,
                sourceOperation,
                actorId: null,
                ipAddress: 'internal',
                errorName,
              });
              this.pendingInMemoryCleanups.delete(item.targetId);
              this.logger.warn(
                {
                  container: item.container,
                  objectKey: item.objectKey,
                  sourceOperation,
                  promotedToDurablePending: true,
                },
                'Promoted volatile in-memory fallback cleanup to durable PostgreSQL MEDIA_BLOB_CLEANUP_PENDING',
              );
            } catch (promoteError) {
              this.logger.error(
                {
                  container: item.container,
                  objectKey: item.objectKey,
                  sourceOperation,
                  storageErrorName: errorName,
                  auditErrorName: promoteError instanceof Error ? promoteError.name : 'UnknownError',
                  traceabilityState: 'unpersisted_in_memory_fallback',
                  recoverableOnRestart: false,
                },
                'Failed to delete media blob and promote volatile cleanup marker to PostgreSQL; retaining in memory',
              );
            }
          } else {
            this.logger.warn(
              {
                container: item.container,
                objectKey: item.objectKey,
                errorName,
              },
              'Pending media blob cleanup retry failed; item remains recoverable',
            );
          }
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

            let durablePendingBlobRecorded = false;
            const previousManagedInTx = this.options.blobStorage?.resolveManagedObject(anonymized.previousAvatarUrl);
            if (previousManagedInTx) {
              await this.recordPendingMediaCleanupMarker({
                container: previousManagedInTx.container,
                objectKey: previousManagedInTx.objectKey,
                sourceOperation: 'anonymize_user',
                actorId,
                ipAddress,
                tx,
              });
              durablePendingBlobRecorded = true;
            }

            return { ...anonymized, durablePendingBlobRecorded };
          })
        : {
            ...(await this.repository.anonymizeUserByAdmin({
              targetUserId,
              actorId,
              requestReference: dto.requestReference,
              reason: dto.reason,
              transferOrganizerToId: dto.transferOrganizerToId,
              ipAddress,
            })),
            durablePendingBlobRecorded: false,
          };

    const previousManagedBlob = this.options.blobStorage?.resolveManagedObject(result.previousAvatarUrl);
    if (previousManagedBlob) {
      await this.cleanupManagedBlobWithTraceability({
        container: previousManagedBlob.container,
        objectKey: previousManagedBlob.objectKey,
        sourceOperation: 'anonymize_user',
        actorId,
        ipAddress,
        hasDurablePendingInDb: result.durablePendingBlobRecorded,
        throwIfNoDurableTraceability: false,
      });
    }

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
        'User suspension activity cleanup executed (MC-RN-114)',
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

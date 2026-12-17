import type { AppLogger } from '../../../../shared/utils/logger';
import type { IAuthTokenCleanupRepository } from '../../repositories/auth-token-cleanup.repository';

export const DEFAULT_TOKEN_CLEANUP_BATCH_SIZE = 500;
export const DEFAULT_TOKEN_CLEANUP_MAX_BATCHES_PER_TICK = 25;

export interface AuthTokenCleanupRunContext {
  readonly now: Date;
  readonly workerId?: string;
  readonly signal?: AbortSignal;
  readonly stopSignal?: AbortSignal;
  renewLease?: () => Promise<boolean>;
}

export interface AuthTokenCleanupServiceOptions {
  readonly batchSize?: number;
  readonly maxBatchesPerTick?: number;
  readonly logger?: AppLogger;
}

export interface AuthTokenCleanupSummary {
  readonly deletedRefreshTokensCount: number;
  readonly clearedPasswordResetTokensCount: number;
  readonly clearedEmailVerificationTokensCount: number;
  readonly totalCleanedCount: number;
  readonly batchesProcessed: number;
  readonly stoppedEarlyDueToLeaseOrAbort: boolean;
  readonly completed: boolean;
  readonly interruptedReason?: 'lease_lost' | 'aborted' | 'max_batches_reached';
}

/**
 * Job D: Cleans expired `RefreshToken` rows and clears expired password-reset and
 * email-verification tokens without deleting users or disturbing active/unexpired-revoked tokens.
 */
export class AuthTokenCleanupService {
  private readonly batchSize: number;
  private readonly maxBatchesPerTick: number;
  private readonly logger?: AppLogger;

  constructor(
    private readonly tokenCleanupRepository: IAuthTokenCleanupRepository,
    options: AuthTokenCleanupServiceOptions = {},
  ) {
    this.batchSize = Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_TOKEN_CLEANUP_BATCH_SIZE));
    this.maxBatchesPerTick = Math.max(
      1,
      Math.trunc(options.maxBatchesPerTick ?? DEFAULT_TOKEN_CLEANUP_MAX_BATCHES_PER_TICK),
    );
    this.logger = options.logger;
  }

  async cleanupExpiredTokens(context: AuthTokenCleanupRunContext): Promise<AuthTokenCleanupSummary> {
    const now = context.now;
    let clearedPasswordResetTokensCount = 0;
    let clearedEmailVerificationTokensCount = 0;
    let batchesProcessed = 0;
    let stoppedEarlyDueToLeaseOrAbort = false;
    let interruptedReason: 'lease_lost' | 'aborted' | 'max_batches_reached' | undefined;

    const runBoundedStage = async (
      runBatch: (cutoffNow: Date, limit: number) => Promise<number>,
    ): Promise<number> => {
      let stageCount = 0;
      let stageReachedBatchLimit = false;
      for (let batch = 0; batch < this.maxBatchesPerTick; batch += 1) {
        if (context.stopSignal?.aborted || context.signal?.aborted) {
          stoppedEarlyDueToLeaseOrAbort = true;
          interruptedReason = 'aborted';
          break;
        }

        if (batchesProcessed > 0 && context.renewLease) {
          const leaseRenewed = await context.renewLease();
          if (!leaseRenewed) {
            stoppedEarlyDueToLeaseOrAbort = true;
            interruptedReason = 'lease_lost';
            break;
          }
        }

        const affected = await runBatch(now, this.batchSize);
        if (affected === 0) {
          break;
        }

        batchesProcessed += 1;
        stageCount += affected;

        if (affected < this.batchSize) {
          break;
        }
        if (batch === this.maxBatchesPerTick - 1) {
          stageReachedBatchLimit = true;
        }
      }
      if (!stoppedEarlyDueToLeaseOrAbort && stageReachedBatchLimit) {
        stoppedEarlyDueToLeaseOrAbort = true;
        interruptedReason = 'max_batches_reached';
      }
      return stageCount;
    };

    const deletedRefreshTokensCount = await runBoundedStage((cutoffNow, limit) =>
      this.tokenCleanupRepository.deleteExpiredRefreshTokensBatch(cutoffNow, limit),
    );

    if (!stoppedEarlyDueToLeaseOrAbort) {
      clearedPasswordResetTokensCount = await runBoundedStage((cutoffNow, limit) =>
        this.tokenCleanupRepository.clearExpiredPasswordResetTokensBatch(cutoffNow, limit),
      );
    }

    if (!stoppedEarlyDueToLeaseOrAbort) {
      clearedEmailVerificationTokensCount = await runBoundedStage((cutoffNow, limit) =>
        this.tokenCleanupRepository.clearExpiredEmailVerificationTokensBatch(cutoffNow, limit),
      );
    }

    const totalCleanedCount =
      deletedRefreshTokensCount + clearedPasswordResetTokensCount + clearedEmailVerificationTokensCount;
    const completed = !stoppedEarlyDueToLeaseOrAbort;

    this.logger?.info(
      {
        workerId: context.workerId,
        jobName: 'CLEANUP_EXPIRED_TOKENS',
        deletedRefreshTokensCount,
        clearedPasswordResetTokensCount,
        clearedEmailVerificationTokensCount,
        totalCleanedCount,
        batchesProcessed,
        stoppedEarlyDueToLeaseOrAbort,
        completed,
        ...(interruptedReason ? { interruptedReason } : {}),
        outcome: completed ? 'auth_token_cleanup_completed' : 'auth_token_cleanup_interrupted',
      },
      completed
        ? 'Completed expired auth token cleanup cycle'
        : 'Interrupted expired auth token cleanup cycle before draining all batches',
    );

    return {
      deletedRefreshTokensCount,
      clearedPasswordResetTokensCount,
      clearedEmailVerificationTokensCount,
      totalCleanedCount,
      batchesProcessed,
      stoppedEarlyDueToLeaseOrAbort,
      completed,
      ...(interruptedReason ? { interruptedReason } : {}),
    };
  }
}

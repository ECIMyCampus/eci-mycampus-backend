import type { AppLogger } from '../../../../shared/utils/logger';
import type { IAuditRetentionRepository } from '../../repositories/audit-retention.repository';

export const AUDIT_RETENTION_DAYS = 180;
export const AUDIT_RETENTION_MS = AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1_000;
export const DEFAULT_AUDIT_PURGE_BATCH_SIZE = 500;
export const DEFAULT_AUDIT_PURGE_MAX_BATCHES_PER_TICK = 25;

export interface AuditRetentionRunContext {
  readonly now: Date;
  readonly workerId?: string;
  readonly signal?: AbortSignal;
  readonly stopSignal?: AbortSignal;
  renewLease?: () => Promise<boolean>;
}

export interface AuditRetentionServiceOptions {
  readonly retentionMs?: number;
  readonly batchSize?: number;
  readonly maxBatchesPerTick?: number;
  readonly logger?: AppLogger;
}

export interface AuditPurgeSummary {
  readonly cutoff: Date;
  readonly deletedCount: number;
  readonly batchesProcessed: number;
  readonly stoppedEarlyDueToLeaseOrAbort: boolean;
  readonly completed: boolean;
  readonly interruptedReason?: 'lease_lost' | 'aborted' | 'max_batches_reached';
}

/**
 * Job C: Batch retention purge for `auth_schema.audit_logs` strictly older than 180 days.
 * Audit logs remain strictly append-only at HTTP layer (no HTTP delete endpoints).
 */
export class AuditRetentionService {
  private readonly retentionMs: number;
  private readonly batchSize: number;
  private readonly maxBatchesPerTick: number;
  private readonly logger?: AppLogger;

  constructor(
    private readonly retentionRepository: IAuditRetentionRepository,
    options: AuditRetentionServiceOptions = {},
  ) {
    this.retentionMs = Math.max(1, Math.trunc(options.retentionMs ?? AUDIT_RETENTION_MS));
    this.batchSize = Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_AUDIT_PURGE_BATCH_SIZE));
    this.maxBatchesPerTick = Math.max(
      1,
      Math.trunc(options.maxBatchesPerTick ?? DEFAULT_AUDIT_PURGE_MAX_BATCHES_PER_TICK),
    );
    this.logger = options.logger;
  }

  async purgeExpiredAuditLogs(context: AuditRetentionRunContext): Promise<AuditPurgeSummary> {
    const cutoff = new Date(context.now.getTime() - this.retentionMs);
    let deletedCount = 0;
    let batchesProcessed = 0;
    let stoppedEarlyDueToLeaseOrAbort = false;
    let interruptedReason: 'lease_lost' | 'aborted' | 'max_batches_reached' | undefined;
    let reachedBatchLimit = false;

    for (let batch = 0; batch < this.maxBatchesPerTick; batch += 1) {
      if (context.stopSignal?.aborted || context.signal?.aborted) {
        stoppedEarlyDueToLeaseOrAbort = true;
        interruptedReason = 'aborted';
        break;
      }

      if (batch > 0 && context.renewLease) {
        const leaseRenewed = await context.renewLease();
        if (!leaseRenewed) {
          stoppedEarlyDueToLeaseOrAbort = true;
          interruptedReason = 'lease_lost';
          break;
        }
      }

      const deletedInBatch = await this.retentionRepository.purgeExpiredAuditLogsBatch(
        cutoff,
        this.batchSize,
      );

      if (deletedInBatch === 0) {
        break;
      }

      batchesProcessed += 1;
      deletedCount += deletedInBatch;

      if (deletedInBatch < this.batchSize) {
        break;
      }
      if (batch === this.maxBatchesPerTick - 1) {
        reachedBatchLimit = true;
      }
    }

    if (!stoppedEarlyDueToLeaseOrAbort && reachedBatchLimit) {
      stoppedEarlyDueToLeaseOrAbort = true;
      interruptedReason = 'max_batches_reached';
    }
    const completed = !stoppedEarlyDueToLeaseOrAbort;

    this.logger?.info(
      {
        workerId: context.workerId,
        jobName: 'PURGE_AUDIT_LOGS',
        deletedCount,
        batchesProcessed,
        stoppedEarlyDueToLeaseOrAbort,
        completed,
        ...(interruptedReason ? { interruptedReason } : {}),
        outcome: completed ? 'audit_retention_purge_completed' : 'audit_retention_purge_interrupted',
      },
      completed
        ? 'Completed audit log retention purge cycle'
        : 'Interrupted audit log retention purge cycle before draining all batches',
    );

    return {
      cutoff,
      deletedCount,
      batchesProcessed,
      stoppedEarlyDueToLeaseOrAbort,
      completed,
      ...(interruptedReason ? { interruptedReason } : {}),
    };
  }
}

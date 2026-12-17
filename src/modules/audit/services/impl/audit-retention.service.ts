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

    for (let batch = 0; batch < this.maxBatchesPerTick; batch += 1) {
      if (context.signal?.aborted) {
        stoppedEarlyDueToLeaseOrAbort = true;
        break;
      }

      if (batch > 0 && context.renewLease) {
        const leaseRenewed = await context.renewLease();
        if (!leaseRenewed) {
          stoppedEarlyDueToLeaseOrAbort = true;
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
    }

    this.logger?.info(
      {
        workerId: context.workerId,
        jobName: 'PURGE_AUDIT_LOGS',
        deletedCount,
        batchesProcessed,
        stoppedEarlyDueToLeaseOrAbort,
        outcome: 'audit_retention_purge_completed',
      },
      'Completed audit log retention purge cycle',
    );

    return {
      cutoff,
      deletedCount,
      batchesProcessed,
      stoppedEarlyDueToLeaseOrAbort,
    };
  }
}

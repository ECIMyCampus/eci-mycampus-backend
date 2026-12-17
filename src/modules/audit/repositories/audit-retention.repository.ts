export interface IAuditRetentionRepository {
  /**
   * Deletes up to `batchSize` audit log records strictly older than `cutoff`
   * (`created_at < cutoff`) in deterministic order and returns deleted row count.
   */
  purgeExpiredAuditLogsBatch(cutoff: Date, batchSize: number): Promise<number>;
}

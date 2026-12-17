export interface AcquiredBackgroundJobLock {
  readonly jobName: string;
  readonly lockedBy: string;
  readonly lockToken: string;
  readonly lockedUntil: Date;
  readonly lastRunAt: Date | null;
}

export interface AcquireBackgroundJobLockParams {
  readonly jobName: string;
  readonly workerId: string;
  readonly leaseDurationMs: number;
}

export interface RenewBackgroundJobLockParams {
  readonly jobName: string;
  readonly workerId: string;
  readonly lockToken: string;
  readonly leaseDurationMs: number;
}

export interface ReleaseBackgroundJobLockParams {
  readonly jobName: string;
  readonly workerId: string;
  readonly lockToken: string;
  readonly markCompleted: boolean;
}

/**
 * Port for distributed multi-replica periodic job locks stored in PostgreSQL
 * (`events_schema.background_job_locks`), safe under PgBouncer transaction pooling.
 */
export interface IBackgroundJobLockRepository {
  acquireLock(params: AcquireBackgroundJobLockParams): Promise<AcquiredBackgroundJobLock | null>;
  renewLock(params: RenewBackgroundJobLockParams): Promise<boolean>;
  releaseLock(params: ReleaseBackgroundJobLockParams): Promise<boolean>;
}

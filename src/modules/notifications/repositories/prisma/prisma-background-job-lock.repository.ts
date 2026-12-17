import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type {
  AcquireBackgroundJobLockParams,
  AcquiredBackgroundJobLock,
  IBackgroundJobLockRepository,
  ReleaseBackgroundJobLockParams,
  RenewBackgroundJobLockParams,
} from '../background-job-lock.repository';

const DEFAULT_LOCK_STATEMENT_TIMEOUT_MS = 5_000;

export interface PrismaBackgroundJobLockRepositoryOptions {
  readonly statementTimeoutMs?: number;
  /** Optional clock override reserved exclusively for deterministic clock-driven tests. */
  readonly clock?: () => Date;
}

interface LockRowProjection {
  jobName: string;
  lockedBy: string;
  lockToken: string;
  lockedUntil: Date;
  lastRunAt: Date | null;
}

/**
 * PostgreSQL implementation of fenced periodic job leases backed by
 * `events_schema.background_job_locks` (no session advisory locks; PgBouncer transaction-mode safe).
 */
export class PrismaBackgroundJobLockRepository implements IBackgroundJobLockRepository {
  private readonly statementTimeoutMs: number;
  private readonly clockOverride?: () => Date;

  constructor(
    private readonly prisma: PrismaClient,
    options: PrismaBackgroundJobLockRepositoryOptions = {},
  ) {
    this.statementTimeoutMs = Math.max(
      500,
      Math.trunc(options.statementTimeoutMs ?? DEFAULT_LOCK_STATEMENT_TIMEOUT_MS),
    );
    this.clockOverride = options.clock;
  }

  private pgNowExpr(): Prisma.Sql {
    const clockOverride = this.clockOverride ? this.clockOverride() : null;
    return Prisma.sql`COALESCE(CAST(${clockOverride} AS TIMESTAMP(3)), (NOW() AT TIME ZONE 'UTC')::timestamp(3))`;
  }

  private async runTimedTx<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(this.statementTimeoutMs)}, true)`;
        return fn(tx);
      },
      { maxWait: this.statementTimeoutMs, timeout: this.statementTimeoutMs },
    );
  }

  async acquireLock(params: AcquireBackgroundJobLockParams): Promise<AcquiredBackgroundJobLock | null> {
    const jobName = params.jobName.trim();
    const workerId = params.workerId.trim();
    if (!jobName || !workerId) {
      return null;
    }

    const leaseMs = Math.max(1_000, Math.trunc(params.leaseDurationMs));
    const lockToken = randomUUID();
    const pgNow = this.pgNowExpr();

    const rows = await this.runTimedTx((tx) =>
      tx.$queryRaw<LockRowProjection[]>`
        INSERT INTO events_schema.background_job_locks (
          "job_name",
          "locked_by",
          "lock_token",
          "locked_until",
          "updated_at"
        )
        VALUES (
          CAST(${jobName} AS TEXT),
          CAST(${workerId} AS TEXT),
          CAST(${lockToken} AS TEXT),
          ${pgNow} + (CAST(${leaseMs} AS DOUBLE PRECISION) * INTERVAL '1 millisecond'),
          ${pgNow}
        )
        ON CONFLICT ("job_name") DO UPDATE
        SET "locked_by" = EXCLUDED."locked_by",
            "lock_token" = EXCLUDED."lock_token",
            "locked_until" = EXCLUDED."locked_until",
            "updated_at" = EXCLUDED."updated_at"
        WHERE events_schema.background_job_locks."locked_until" IS NULL
           OR events_schema.background_job_locks."locked_until" <= ${pgNow}
        RETURNING
          "job_name" AS "jobName",
          "locked_by" AS "lockedBy",
          "lock_token" AS "lockToken",
          "locked_until" AS "lockedUntil",
          "last_run_at" AS "lastRunAt"
      `,
    );

    const row = rows[0];
    if (!row) {
      return null;
    }

    return {
      jobName: row.jobName,
      lockedBy: row.lockedBy,
      lockToken: row.lockToken,
      lockedUntil: row.lockedUntil,
      lastRunAt: row.lastRunAt,
    };
  }

  async renewLock(params: RenewBackgroundJobLockParams): Promise<boolean> {
    const jobName = params.jobName.trim();
    const workerId = params.workerId.trim();
    const lockToken = params.lockToken.trim();
    if (!jobName || !workerId || !lockToken) {
      return false;
    }

    const leaseMs = Math.max(1_000, Math.trunc(params.leaseDurationMs));
    const pgNow = this.pgNowExpr();

    const rows = await this.runTimedTx((tx) =>
      tx.$queryRaw<Array<{ jobName: string }>>`
        UPDATE events_schema.background_job_locks
        SET "locked_until" = ${pgNow} + (CAST(${leaseMs} AS DOUBLE PRECISION) * INTERVAL '1 millisecond'),
            "updated_at" = ${pgNow}
        WHERE "job_name" = CAST(${jobName} AS TEXT)
          AND "locked_by" IS NOT NULL
          AND "locked_by" = CAST(${workerId} AS TEXT)
          AND "lock_token" IS NOT NULL
          AND "lock_token" = CAST(${lockToken} AS TEXT)
          AND "locked_until" IS NOT NULL
          AND "locked_until" > ${pgNow}
        RETURNING "job_name" AS "jobName"
      `,
    );

    return rows.length === 1;
  }

  async releaseLock(params: ReleaseBackgroundJobLockParams): Promise<boolean> {
    const jobName = params.jobName.trim();
    const workerId = params.workerId.trim();
    const lockToken = params.lockToken.trim();
    if (!jobName || !workerId || !lockToken) {
      return false;
    }

    const pgNow = this.pgNowExpr();
    const rows = await this.runTimedTx((tx) =>
      tx.$queryRaw<Array<{ jobName: string }>>`
        UPDATE events_schema.background_job_locks
        SET "locked_by" = NULL,
            "lock_token" = NULL,
            "locked_until" = NULL,
            "last_run_at" = CASE
              WHEN CAST(${params.markCompleted} AS BOOLEAN) THEN ${pgNow}
              ELSE "last_run_at"
            END,
            "updated_at" = ${pgNow}
        WHERE "job_name" = CAST(${jobName} AS TEXT)
          AND "locked_by" IS NOT NULL
          AND "locked_by" = CAST(${workerId} AS TEXT)
          AND "lock_token" IS NOT NULL
          AND "lock_token" = CAST(${lockToken} AS TEXT)
          AND "locked_until" IS NOT NULL
          AND "locked_until" > ${pgNow}
        RETURNING "job_name" AS "jobName"
      `,
    );

    return rows.length === 1;
  }
}

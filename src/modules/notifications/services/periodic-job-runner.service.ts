import type { AppLogger } from '../../../shared/utils/logger';
import type {
  AcquiredBackgroundJobLock,
  IBackgroundJobLockRepository,
} from '../repositories/background-job-lock.repository';
import { sanitizeOutboxErrorMessage } from './outbox-retry-policy';

type AcquireLockAttemptResult =
  | { readonly status: 'acquired'; readonly lock: AcquiredBackgroundJobLock }
  | { readonly status: 'busy' }
  | { readonly status: 'error'; readonly error: string };

export type PeriodicJobInterruptionReason = 'lease_lost' | 'aborted' | 'max_batches_reached';

export interface PeriodicJobRunContext {
  readonly workerId: string;
  readonly lockToken: string;
  readonly now: Date;
  readonly signal: AbortSignal;
  readonly stopSignal: AbortSignal;
  renewLease: () => Promise<boolean>;
}

export interface PeriodicJobResult {
  readonly processedCount: number;
  readonly completed: boolean;
  readonly interruptedReason?: PeriodicJobInterruptionReason;
  readonly details?: Record<string, unknown>;
}

export interface PeriodicJobDefinition {
  readonly jobName: string;
  readonly intervalMs: number;
  readonly leaseDurationMs: number;
  run(context: PeriodicJobRunContext): Promise<PeriodicJobResult>;
}

export interface PeriodicJobExecutionEntry {
  readonly jobName: string;
  readonly status: 'executed' | 'interrupted' | 'lock_busy' | 'not_due' | 'failed';
  readonly processedCount: number;
  readonly interruptedReason?: PeriodicJobInterruptionReason;
  readonly error?: string;
}

export interface PeriodicJobCycleSummary {
  readonly executed: number;
  readonly interrupted: number;
  readonly skippedLockBusy: number;
  readonly skippedNotDue: number;
  readonly failed: number;
  readonly results: PeriodicJobExecutionEntry[];
}

export interface PeriodicJobRunnerOptions {
  readonly workerId: string;
  readonly clock?: () => Date;
  readonly logger?: AppLogger;
}

/**
 * Coordinates multi-replica periodic jobs inside the modular monolith using fenced
 * PostgreSQL locks (`IBackgroundJobLockRepository`), injectable `Clock`, and fault isolation.
 */
export class PeriodicJobRunnerService {
  private readonly workerId: string;
  private readonly clock: () => Date;
  private readonly logger?: AppLogger;
  private readonly nextLocalEligibleAtMs = new Map<string, number>();

  constructor(
    private readonly lockRepository: IBackgroundJobLockRepository,
    private readonly jobs: readonly PeriodicJobDefinition[],
    options: PeriodicJobRunnerOptions,
  ) {
    this.workerId = options.workerId.trim();
    this.clock = options.clock ?? (() => new Date());
    this.logger = options.logger;
  }

  getRegisteredJobNames(): string[] {
    return this.jobs.map((job) => job.jobName);
  }

  async runDueJobs(
    options: {
      readonly force?: boolean;
      readonly jobNames?: readonly string[];
      readonly signal?: AbortSignal;
      readonly stopSignal?: AbortSignal;
    } = {},
  ): Promise<PeriodicJobCycleSummary> {
    const force = options.force === true;
    const filterSet = options.jobNames ? new Set(options.jobNames) : null;
    const results: PeriodicJobExecutionEntry[] = [];
    let executed = 0;
    let interrupted = 0;
    let skippedLockBusy = 0;
    let skippedNotDue = 0;
    let failed = 0;

    for (const job of this.jobs) {
      if (filterSet && !filterSet.has(job.jobName)) {
        continue;
      }
      if (options.stopSignal?.aborted || options.signal?.aborted) {
        break;
      }

      const now = this.clock();
      const nowMs = now.getTime();
      const localNextDue = this.nextLocalEligibleAtMs.get(job.jobName) ?? 0;
      if (!force && nowMs < localNextDue) {
        skippedNotDue += 1;
        results.push({ jobName: job.jobName, status: 'not_due', processedCount: 0 });
        continue;
      }

      const acquisition = await this.safeAcquireLock(job);
      if (acquisition.status === 'busy') {
        skippedLockBusy += 1;
        results.push({ jobName: job.jobName, status: 'lock_busy', processedCount: 0 });
        continue;
      }
      if (acquisition.status === 'error') {
        failed += 1;
        results.push({
          jobName: job.jobName,
          status: 'failed',
          processedCount: 0,
          error: acquisition.error,
        });
        continue;
      }

      const lock = acquisition.lock;
      if (options.stopSignal?.aborted || options.signal?.aborted) {
        await this.safeReleaseLock(job.jobName, lock.lockToken, false);
        break;
      }

      if (!force && lock.lastRunAt && nowMs - lock.lastRunAt.getTime() < job.intervalMs) {
        this.nextLocalEligibleAtMs.set(job.jobName, lock.lastRunAt.getTime() + job.intervalMs);
        skippedNotDue += 1;
        results.push({ jobName: job.jobName, status: 'not_due', processedCount: 0 });
        await this.safeReleaseLock(job.jobName, lock.lockToken, false);
        continue;
      }

      const hardAbortController = new AbortController();
      const stopAbortController = new AbortController();
      const externalSignal = options.signal;
      const externalStopSignal = options.stopSignal;

      const onExternalAbort = () => {
        const reason = externalSignal?.reason ?? new Error('Job aborted');
        hardAbortController.abort(reason);
        stopAbortController.abort(reason);
      };
      const onExternalStop = () => {
        stopAbortController.abort(externalStopSignal?.reason ?? new Error('Job stop requested'));
      };

      if (externalSignal?.aborted) {
        onExternalAbort();
      } else if (externalSignal) {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }

      if (externalStopSignal?.aborted) {
        onExternalStop();
      } else if (externalStopSignal && externalStopSignal !== externalSignal) {
        externalStopSignal.addEventListener('abort', onExternalStop, { once: true });
      }

      let leaseLostDuringRun = false;
      let outcome: PeriodicJobResult | null = null;
      let wasAborted = false;
      let runFailed = false;
      let runError: unknown = null;

      try {
        outcome = await job.run({
          workerId: this.workerId,
          lockToken: lock.lockToken,
          now: this.clock(),
          signal: hardAbortController.signal,
          stopSignal: stopAbortController.signal,
          renewLease: async () => {
            const renewed = await this.lockRepository.renewLock({
              jobName: job.jobName,
              workerId: this.workerId,
              lockToken: lock.lockToken,
              leaseDurationMs: job.leaseDurationMs,
            });
            if (!renewed) {
              leaseLostDuringRun = true;
            }
            return renewed;
          },
        });
        wasAborted = hardAbortController.signal.aborted || stopAbortController.signal.aborted;
      } catch (err: unknown) {
        runFailed = true;
        runError = err;
      } finally {
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
        if (externalStopSignal && externalStopSignal !== externalSignal) {
          externalStopSignal.removeEventListener('abort', onExternalStop);
        }
      }

      if (runFailed) {
        await this.safeReleaseLock(job.jobName, lock.lockToken, false);
        this.nextLocalEligibleAtMs.delete(job.jobName);
        failed += 1;
        const sanitizedError = sanitizeOutboxErrorMessage(
          runError instanceof Error ? runError.message : 'Periodic job execution failure',
        );
        results.push({
          jobName: job.jobName,
          status: 'failed',
          processedCount: 0,
          error: sanitizedError,
        });
        this.logger?.error(
          {
            jobName: job.jobName,
            workerId: this.workerId,
            errorName: runError instanceof Error ? runError.name : 'Error',
            error: sanitizedError,
            outcome: 'periodic_job_failed',
          },
          'Periodic maintenance job failed; lock will be released without advancing schedule',
        );
        continue;
      }

      const resolvedOutcome = outcome!;
      const isLocallyCompleted = resolvedOutcome.completed === true && !leaseLostDuringRun && !wasAborted;
      if (!isLocallyCompleted) {
        await this.safeReleaseLock(job.jobName, lock.lockToken, false);
        this.nextLocalEligibleAtMs.delete(job.jobName);
        const interruptedReason: PeriodicJobInterruptionReason = leaseLostDuringRun
          ? 'lease_lost'
          : wasAborted
            ? 'aborted'
            : (resolvedOutcome.interruptedReason ?? 'aborted');
        interrupted += 1;
        results.push({
          jobName: job.jobName,
          status: 'interrupted',
          processedCount: resolvedOutcome.processedCount,
          interruptedReason,
        });

        this.logger?.warn(
          {
            jobName: job.jobName,
            workerId: this.workerId,
            processedCount: resolvedOutcome.processedCount,
            interruptedReason,
            ...(resolvedOutcome.details ?? {}),
            outcome: 'periodic_job_interrupted',
          },
          'Periodic maintenance job interrupted before completion; lock will be released without advancing schedule',
        );
        continue;
      }

      const released = await this.safeReleaseLock(job.jobName, lock.lockToken, true);
      if (!released) {
        this.nextLocalEligibleAtMs.delete(job.jobName);
        interrupted += 1;
        results.push({
          jobName: job.jobName,
          status: 'interrupted',
          processedCount: resolvedOutcome.processedCount,
          interruptedReason: 'lease_lost',
        });

        this.logger?.warn(
          {
            jobName: job.jobName,
            workerId: this.workerId,
            processedCount: resolvedOutcome.processedCount,
            interruptedReason: 'lease_lost',
            ...(resolvedOutcome.details ?? {}),
            outcome: 'periodic_job_completion_rejected',
          },
          'Periodic maintenance job finished locally but PostgreSQL rejected lock release/completion; schedule not advanced',
        );
        continue;
      }

      this.nextLocalEligibleAtMs.set(job.jobName, this.clock().getTime() + job.intervalMs);
      executed += 1;
      results.push({
        jobName: job.jobName,
        status: 'executed',
        processedCount: resolvedOutcome.processedCount,
      });

      this.logger?.info(
        {
          jobName: job.jobName,
          workerId: this.workerId,
          processedCount: resolvedOutcome.processedCount,
          ...(resolvedOutcome.details ?? {}),
          outcome: 'periodic_job_completed',
        },
        'Periodic maintenance job executed successfully',
      );
    }

    return {
      executed,
      interrupted,
      skippedLockBusy,
      skippedNotDue,
      failed,
      results,
    };
  }

  private async safeAcquireLock(job: PeriodicJobDefinition): Promise<AcquireLockAttemptResult> {
    try {
      const lock = await this.lockRepository.acquireLock({
        jobName: job.jobName,
        workerId: this.workerId,
        leaseDurationMs: job.leaseDurationMs,
      });
      return lock ? { status: 'acquired', lock } : { status: 'busy' };
    } catch (err: unknown) {
      const sanitizedError = sanitizeOutboxErrorMessage(
        err instanceof Error ? err.message : 'Failed to acquire job lock',
      );
      this.logger?.error(
        {
          jobName: job.jobName,
          workerId: this.workerId,
          errorName: err instanceof Error ? err.name : 'Error',
          error: sanitizedError,
          outcome: 'periodic_job_lock_error',
        },
        'Failed to acquire distributed periodic job lock',
      );
      return { status: 'error', error: sanitizedError };
    }
  }

  private async safeReleaseLock(jobName: string, lockToken: string, markCompleted: boolean): Promise<boolean> {
    try {
      const released = await this.lockRepository.releaseLock({
        jobName,
        workerId: this.workerId,
        lockToken,
        markCompleted,
      });
      if (!released) {
        this.logger?.warn(
          {
            jobName,
            workerId: this.workerId,
            markCompleted,
            outcome: 'periodic_job_unlock_rejected',
          },
          'Distributed periodic job lock release rejected (expired lease or ownership lost)',
        );
      }
      return released;
    } catch (err: unknown) {
      this.logger?.warn(
        {
          jobName,
          workerId: this.workerId,
          errorName: err instanceof Error ? err.name : 'Error',
          error: sanitizeOutboxErrorMessage(err instanceof Error ? err.message : 'Failed to release job lock'),
          outcome: 'periodic_job_unlock_error',
        },
        'Failed to release distributed periodic job lock cleanly; lease expiration will recover it',
      );
      return false;
    }
  }
}

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PeriodicJobRunnerService,
  type AcquireBackgroundJobLockParams,
  type AcquiredBackgroundJobLock,
  type IBackgroundJobLockRepository,
  type PeriodicJobDefinition,
  type ReleaseBackgroundJobLockParams,
  type RenewBackgroundJobLockParams,
} from '../../../src/modules/notifications';

interface LockRow {
  jobName: string;
  lockedBy: string | null;
  lockToken: string | null;
  lockedUntil: Date | null;
  lastRunAt: Date | null;
}

class InMemoryBackgroundJobLockRepository implements IBackgroundJobLockRepository {
  private readonly rows = new Map<string, LockRow>();

  constructor(private readonly clock: () => Date) {}

  async acquireLock(params: AcquireBackgroundJobLockParams): Promise<AcquiredBackgroundJobLock | null> {
    const now = this.clock();
    const existing = this.rows.get(params.jobName);
    if (existing && existing.lockedUntil && existing.lockedUntil.getTime() > now.getTime()) {
      return null;
    }

    const token = randomUUID();
    const lockedUntil = new Date(now.getTime() + params.leaseDurationMs);
    const lastRunAt = existing?.lastRunAt ?? null;
    this.rows.set(params.jobName, {
      jobName: params.jobName,
      lockedBy: params.workerId,
      lockToken: token,
      lockedUntil,
      lastRunAt,
    });

    return {
      jobName: params.jobName,
      lockedBy: params.workerId,
      lockToken: token,
      lockedUntil,
      lastRunAt,
    };
  }

  async renewLock(params: RenewBackgroundJobLockParams): Promise<boolean> {
    const now = this.clock();
    const existing = this.rows.get(params.jobName);
    if (
      !existing ||
      existing.lockedBy !== params.workerId ||
      existing.lockToken !== params.lockToken ||
      !existing.lockedUntil ||
      existing.lockedUntil.getTime() <= now.getTime()
    ) {
      return false;
    }
    existing.lockedUntil = new Date(now.getTime() + params.leaseDurationMs);
    return true;
  }

  async releaseLock(params: ReleaseBackgroundJobLockParams): Promise<boolean> {
    const now = this.clock();
    const existing = this.rows.get(params.jobName);
    if (!existing || existing.lockedBy !== params.workerId || existing.lockToken !== params.lockToken) {
      return false;
    }
    existing.lockedBy = null;
    existing.lockToken = null;
    existing.lockedUntil = null;
    if (params.markCompleted) {
      existing.lastRunAt = now;
    }
    return true;
  }

  inspect(jobName: string): LockRow | undefined {
    return this.rows.get(jobName);
  }
}

describe('PeriodicJobRunnerService (multi-réplica, fencing y recuperación)', () => {
  it('impide ejecución simultánea en dos réplicas y respeta intervalMs compartido', async () => {
    let nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const clock = () => new Date(nowMs);
    const lockRepo = new InMemoryBackgroundJobLockRepository(clock);

    let executionsA = 0;
    let executionsB = 0;
    let releaseFirstJob!: () => void;
    const firstJobStarted = new Promise<void>((res) => {
      const waitGate = new Promise<void>((gateRes) => {
        releaseFirstJob = gateRes;
      });
      void waitGate;
      res();
    });

    let gateResolve!: () => void;
    const gate = new Promise<void>((res) => {
      gateResolve = res;
    });

    const jobA: PeriodicJobDefinition = {
      jobName: 'EVENT_REMINDER_1H',
      intervalMs: 60_000,
      leaseDurationMs: 30_000,
      async run() {
        executionsA += 1;
        await gate;
        return { processedCount: 3 };
      },
    };
    const jobB: PeriodicJobDefinition = {
      jobName: 'EVENT_REMINDER_1H',
      intervalMs: 60_000,
      leaseDurationMs: 30_000,
      async run() {
        executionsB += 1;
        return { processedCount: 3 };
      },
    };

    const runnerA = new PeriodicJobRunnerService(lockRepo, [jobA], { workerId: 'replica-A', clock });
    const runnerB = new PeriodicJobRunnerService(lockRepo, [jobB], { workerId: 'replica-B', clock });

    await firstJobStarted;
    void releaseFirstJob;

    const promiseA = runnerA.runDueJobs();
    await new Promise((r) => setTimeout(r, 10));

    // Mientras réplica A tiene el lock, réplica B omite con lock_busy
    const busySummary = await runnerB.runDueJobs();
    expect(busySummary.skippedLockBusy).toBe(1);
    expect(executionsB).toBe(0);

    gateResolve();
    const doneA = await promiseA;
    expect(doneA.executed).toBe(1);
    expect(executionsA).toBe(1);

    // Antes de cumplirse 60 s, réplica B ve lastRunAt en BD y omite con not_due
    nowMs += 10_000;
    const notDueSummary = await runnerB.runDueJobs();
    expect(notDueSummary.skippedNotDue).toBe(1);
    expect(executionsB).toBe(0);

    // Pasados los 60 s, réplica B ejecuta normalmente
    nowMs += 51_000;
    const ranB = await runnerB.runDueJobs();
    expect(ranB.executed).toBe(1);
    expect(executionsB).toBe(1);
  });

  it('recupera lock expirado en réplica caída y el fencing impide que réplica antigua libere lock nuevo', async () => {
    let nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const clock = () => new Date(nowMs);
    const lockRepo = new InMemoryBackgroundJobLockRepository(clock);

    const crashedAcquisition = await lockRepo.acquireLock({
      jobName: 'AUTO_ARCHIVE_EVENTS',
      workerId: 'replica-crashed',
      leaseDurationMs: 10_000,
    });
    expect(crashedAcquisition).not.toBeNull();

    // Avanza el reloj tras expirar el lease
    nowMs += 15_000;

    let survivorRuns = 0;
    const runnerSurvivor = new PeriodicJobRunnerService(
      lockRepo,
      [
        {
          jobName: 'AUTO_ARCHIVE_EVENTS',
          intervalMs: 60_000,
          leaseDurationMs: 30_000,
          async run(ctx) {
            survivorRuns += 1;
            // Simula que la réplica caída despierta e intenta liberar con token viejo -> rechazado por fencing
            const staleRelease = await lockRepo.releaseLock({
              jobName: 'AUTO_ARCHIVE_EVENTS',
              workerId: 'replica-crashed',
              lockToken: crashedAcquisition!.lockToken,
              markCompleted: true,
            });
            expect(staleRelease).toBe(false);
            expect(await ctx.renewLease()).toBe(true);
            return { processedCount: 2 };
          },
        },
      ],
      { workerId: 'replica-survivor', clock },
    );

    const summary = await runnerSurvivor.runDueJobs();
    expect(summary.executed).toBe(1);
    expect(survivorRuns).toBe(1);
  });

  it('aisla fallos de un job para que los siguientes ejecuten y permite reintento tras error sin avanzar lastRunAt', async () => {
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const clock = () => new Date(nowMs);
    const lockRepo = new InMemoryBackgroundJobLockRepository(clock);

    let shouldFail = true;
    let failingAttempts = 0;
    let secondJobRuns = 0;

    const runner = new PeriodicJobRunnerService(
      lockRepo,
      [
        {
          jobName: 'JOB_FAILING',
          intervalMs: 300_000,
          leaseDurationMs: 30_000,
          async run() {
            failingAttempts += 1;
            if (shouldFail) {
              throw new Error('DB deadlock transient');
            }
            return { processedCount: 4 };
          },
        },
        {
          jobName: 'JOB_HEALTHY',
          intervalMs: 300_000,
          leaseDurationMs: 30_000,
          async run() {
            secondJobRuns += 1;
            return { processedCount: 1 };
          },
        },
      ],
      { workerId: 'worker-isolation', clock },
    );

    const first = await runner.runDueJobs();
    expect(first.failed).toBe(1);
    expect(first.executed).toBe(1);
    expect(secondJobRuns).toBe(1);
    expect(lockRepo.inspect('JOB_FAILING')?.lastRunAt).toBeNull();
    expect(lockRepo.inspect('JOB_FAILING')?.lockToken).toBeNull();

    // Segundo intento recupera inmediatamente el job fallido, mientras JOB_HEALTHY queda not_due
    shouldFail = false;
    const second = await runner.runDueJobs();
    expect(failingAttempts).toBe(2);
    expect(second.executed).toBe(1);
    expect(second.skippedNotDue).toBe(1);
    expect(lockRepo.inspect('JOB_FAILING')?.lastRunAt).not.toBeNull();
  });
});

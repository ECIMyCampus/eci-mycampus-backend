import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  PeriodicJobRunnerService,
  type AcquireBackgroundJobLockParams,
  type AcquiredBackgroundJobLock,
  type IBackgroundJobLockRepository,
  type PeriodicJobDefinition,
  type ReleaseBackgroundJobLockParams,
  type RenewBackgroundJobLockParams,
} from '../../../src/modules/notifications';
import type { AppLogger } from '../../../src/shared/utils/logger';

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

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
    if (
      !existing ||
      existing.lockedBy !== params.workerId ||
      existing.lockToken !== params.lockToken ||
      !existing.lockedUntil ||
      existing.lockedUntil.getTime() <= now.getTime()
    ) {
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
    const replicaAEnteredRun = deferred<void>();
    const releaseReplicaARun = deferred<void>();

    const jobA: PeriodicJobDefinition = {
      jobName: 'EVENT_REMINDER_1H',
      intervalMs: 60_000,
      leaseDurationMs: 30_000,
      async run() {
        executionsA += 1;
        expect(lockRepo.inspect('EVENT_REMINDER_1H')?.lockedBy).toBe('replica-A');
        replicaAEnteredRun.resolve();
        await releaseReplicaARun.promise;
        return { processedCount: 3, completed: true };
      },
    };
    const jobB: PeriodicJobDefinition = {
      jobName: 'EVENT_REMINDER_1H',
      intervalMs: 60_000,
      leaseDurationMs: 30_000,
      async run() {
        executionsB += 1;
        return { processedCount: 3, completed: true };
      },
    };

    const runnerA = new PeriodicJobRunnerService(lockRepo, [jobA], { workerId: 'replica-A', clock });
    const runnerB = new PeriodicJobRunnerService(lockRepo, [jobB], { workerId: 'replica-B', clock });

    const promiseA = runnerA.runDueJobs();
    await replicaAEnteredRun.promise;

    // Mientras réplica A tiene el lock dentro de job.run(), réplica B omite con lock_busy
    const busySummary = await runnerB.runDueJobs();
    expect(busySummary.skippedLockBusy).toBe(1);
    expect(executionsB).toBe(0);

    releaseReplicaARun.resolve();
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
            return { processedCount: 2, completed: true };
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
            return { processedCount: 4, completed: true };
          },
        },
        {
          jobName: 'JOB_HEALTHY',
          intervalMs: 300_000,
          leaseDurationMs: 30_000,
          async run() {
            secondJobRuns += 1;
            return { processedCount: 1, completed: true };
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

  it('si stopSignal o signal se activan mientras acquireLock está pendiente, libera el lock sin marcar completado y no ejecuta job.run()', async () => {
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const clock = () => new Date(nowMs);
    const backingRepo = new InMemoryBackgroundJobLockRepository(clock);

    const acquireEntered = deferred<void>();
    const releaseAcquire = deferred<void>();
    const releaseCalls: ReleaseBackgroundJobLockParams[] = [];
    let acquiredToken: string | null = null;
    let jobRunCalls = 0;

    const synchronizedLockRepo: IBackgroundJobLockRepository = {
      async acquireLock(params) {
        acquireEntered.resolve();
        await releaseAcquire.promise;
        const lock = await backingRepo.acquireLock(params);
        acquiredToken = lock?.lockToken ?? null;
        return lock;
      },
      renewLock: (params) => backingRepo.renewLock(params),
      async releaseLock(params) {
        releaseCalls.push(params);
        return backingRepo.releaseLock(params);
      },
    };

    const runner = new PeriodicJobRunnerService(
      synchronizedLockRepo,
      [
        {
          jobName: 'EVENT_REMINDER_1H',
          intervalMs: 60_000,
          leaseDurationMs: 30_000,
          async run() {
            jobRunCalls += 1;
            return { processedCount: 1, completed: true };
          },
        },
        {
          jobName: 'AUTO_ARCHIVE_EVENTS',
          intervalMs: 60_000,
          leaseDurationMs: 30_000,
          async run() {
            jobRunCalls += 1;
            return { processedCount: 1, completed: true };
          },
        },
      ],
      { workerId: 'worker-shutdown-race', clock },
    );

    const stopController = new AbortController();
    const runPromise = runner.runDueJobs({ stopSignal: stopController.signal });

    // 1. safeAcquireLock comenzó y queda pendiente esperando BD
    await acquireEntered.promise;
    // 2. Se activa stopSignal durante la adquisición pendiente
    stopController.abort(new Error('Shutdown started while acquiring lock'));
    // 3. Termina exitosamente la adquisición del lock
    releaseAcquire.resolve();

    const summary = await runPromise;

    // 4-6. Se liberó sin marcar completado, no corrió job.run() y lastRunAt/estado quedan intactos
    expect(jobRunCalls).toBe(0);
    expect(summary).toEqual({
      executed: 0,
      interrupted: 0,
      skippedLockBusy: 0,
      skippedNotDue: 0,
      failed: 0,
      results: [],
    });
    expect(acquiredToken).not.toBeNull();
    expect(releaseCalls).toEqual([
      {
        jobName: 'EVENT_REMINDER_1H',
        workerId: 'worker-shutdown-race',
        lockToken: acquiredToken,
        markCompleted: false,
      },
    ]);
    expect(backingRepo.inspect('EVENT_REMINDER_1H')).toEqual({
      jobName: 'EVENT_REMINDER_1H',
      lockedBy: null,
      lockToken: null,
      lockedUntil: null,
      lastRunAt: null,
    });
  });

  it('distingue errores de infraestructura al adquirir lock (failed con log sanitizado) de locks ocupados (lock_busy)', async () => {
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const clock = () => new Date(nowMs);
    const backingRepo = new InMemoryBackgroundJobLockRepository(clock);

    await backingRepo.acquireLock({
      jobName: 'JOB_BUSY',
      workerId: 'replica-other',
      leaseDurationMs: 30_000,
    });

    const lockRepoWithFailure: IBackgroundJobLockRepository = {
      async acquireLock(params) {
        if (params.jobName === 'JOB_INFRA_ERROR') {
          throw new Error('connect ECONNREFUSED postgres://dbuser:topsecret@10.0.0.5:5432/ecidb?token=abc');
        }
        return backingRepo.acquireLock(params);
      },
      renewLock: (params) => backingRepo.renewLock(params),
      releaseLock: (params) => backingRepo.releaseLock(params),
    };

    const logger: AppLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as AppLogger;

    let healthyRuns = 0;
    const runner = new PeriodicJobRunnerService(
      lockRepoWithFailure,
      [
        {
          jobName: 'JOB_INFRA_ERROR',
          intervalMs: 60_000,
          leaseDurationMs: 30_000,
          async run() {
            return { processedCount: 1, completed: true };
          },
        },
        {
          jobName: 'JOB_BUSY',
          intervalMs: 60_000,
          leaseDurationMs: 30_000,
          async run() {
            return { processedCount: 1, completed: true };
          },
        },
        {
          jobName: 'JOB_HEALTHY_AFTER_ERROR',
          intervalMs: 60_000,
          leaseDurationMs: 30_000,
          async run() {
            healthyRuns += 1;
            return { processedCount: 2, completed: true };
          },
        },
      ],
      { workerId: 'worker-classify', clock, logger },
    );

    const summary = await runner.runDueJobs();
    expect(healthyRuns).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.skippedLockBusy).toBe(1);
    expect(summary.executed).toBe(1);
    expect(summary.results[0]).toMatchObject({
      jobName: 'JOB_INFRA_ERROR',
      status: 'failed',
      processedCount: 0,
    });
    expect(summary.results[0]?.error).toContain('[redacted-credentials]');
    expect(summary.results[0]?.error).not.toContain('topsecret');
    expect(summary.results[0]?.error).not.toContain('dbuser');
    expect(summary.results[0]?.error).not.toContain('=abc');
    expect(summary.results[1]).toEqual({
      jobName: 'JOB_BUSY',
      status: 'lock_busy',
      processedCount: 0,
    });
    expect(summary.results[2]).toEqual({
      jobName: 'JOB_HEALTHY_AFTER_ERROR',
      status: 'executed',
      processedCount: 2,
    });

    expect(logger.error).toHaveBeenCalledTimes(1);
    const loggedMeta = (logger.error as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      error?: string;
      outcome?: string;
    };
    expect(loggedMeta.outcome).toBe('periodic_job_lock_error');
    expect(loggedMeta.error).toContain('[redacted-credentials]');
    expect(loggedMeta.error).not.toContain('topsecret');
    expect(loggedMeta.error).not.toContain('dbuser');
    expect(loggedMeta.error).not.toContain('=abc');
  });

  it('Escenarios B y C: pérdida de lease interrumpe sin marcar completado y habilita reintento; ejecución completa sí marca lastRunAt y retira listeners', async () => {
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const clock = () => new Date(nowMs);
    const backingRepo = new InMemoryBackgroundJobLockRepository(clock);
    const releaseCalls: ReleaseBackgroundJobLockParams[] = [];

    let expireLeaseNow = true;
    let batchesExecuted = 0;
    let subsequentJobRuns = 0;

    const trackedRepo: IBackgroundJobLockRepository = {
      acquireLock: (params) => backingRepo.acquireLock(params),
      async renewLock(params) {
        if (expireLeaseNow) {
          return false;
        }
        return backingRepo.renewLock(params);
      },
      async releaseLock(params) {
        releaseCalls.push(params);
        return backingRepo.releaseLock(params);
      },
    };

    const signalCtrl = new AbortController();
    const stopCtrl = new AbortController();
    const removeSignalSpy = vi.spyOn(signalCtrl.signal, 'removeEventListener');
    const removeStopSpy = vi.spyOn(stopCtrl.signal, 'removeEventListener');

    const runner = new PeriodicJobRunnerService(
      trackedRepo,
      [
        {
          jobName: 'MULTI_BATCH_JOB',
          intervalMs: 3_600_000,
          leaseDurationMs: 30_000,
          async run(ctx) {
            batchesExecuted += 1;
            const renewed = await ctx.renewLease();
            if (!renewed) {
              return {
                processedCount: 1,
                completed: false,
                interruptedReason: 'lease_lost',
              };
            }
            batchesExecuted += 1;
            return { processedCount: 2, completed: true };
          },
        },
        {
          jobName: 'OTHER_ISOLATED_JOB',
          intervalMs: 3_600_000,
          leaseDurationMs: 30_000,
          async run() {
            subsequentJobRuns += 1;
            return { processedCount: 1, completed: true };
          },
        },
      ],
      { workerId: 'worker-lease-b', clock },
    );

    // Escenario B: primer ciclo pierde lease tras lote 1 -> interrumpido, NO suprime siguiente intento, NO marca lastRunAt, y el siguiente job sí ejecuta
    const first = await runner.runDueJobs({
      signal: signalCtrl.signal,
      stopSignal: stopCtrl.signal,
    });
    expect(batchesExecuted).toBe(1);
    expect(subsequentJobRuns).toBe(1);
    expect(first).toEqual({
      executed: 1,
      interrupted: 1,
      skippedLockBusy: 0,
      skippedNotDue: 0,
      failed: 0,
      results: [
        {
          jobName: 'MULTI_BATCH_JOB',
          status: 'interrupted',
          processedCount: 1,
          interruptedReason: 'lease_lost',
        },
        {
          jobName: 'OTHER_ISOLATED_JOB',
          status: 'executed',
          processedCount: 1,
        },
      ],
    });
    expect(backingRepo.inspect('MULTI_BATCH_JOB')?.lastRunAt).toBeNull();
    expect(releaseCalls[0]?.markCompleted).toBe(false);
    expect(removeSignalSpy).toHaveBeenCalledTimes(2);
    expect(removeStopSpy).toHaveBeenCalledTimes(2);

    // Escenario C: en el siguiente ciclo inmediato MULTI_BATCH_JOB sí recupera el trabajo pendiente (sin esperar 3_600_000 ms) y al completar marca lastRunAt
    expireLeaseNow = false;
    batchesExecuted = 0;
    const second = await runner.runDueJobs({
      signal: signalCtrl.signal,
      stopSignal: stopCtrl.signal,
    });
    expect(batchesExecuted).toBe(2);
    expect(second).toEqual({
      executed: 1,
      interrupted: 0,
      skippedLockBusy: 0,
      skippedNotDue: 1,
      failed: 0,
      results: [
        {
          jobName: 'MULTI_BATCH_JOB',
          status: 'executed',
          processedCount: 2,
        },
        {
          jobName: 'OTHER_ISOLATED_JOB',
          status: 'not_due',
          processedCount: 0,
        },
      ],
    });
    expect(backingRepo.inspect('MULTI_BATCH_JOB')?.lastRunAt).toEqual(new Date(nowMs));
    expect(releaseCalls.at(-1)?.markCompleted).toBe(true);
  });

  it('Escenario E (Multi-réplica): réplica A pierde el lease, réplica B lo recupera y A no puede marcar completado ni liberar el lock de B', async () => {
    let nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const clock = () => new Date(nowMs);
    const lockRepo = new InMemoryBackgroundJobLockRepository(clock);

    const replicaABatch1Done = deferred<void>();
    const releaseReplicaAAfterExpiry = deferred<void>();
    let replicaABatches = 0;
    let replicaBBatches = 0;

    const runnerA = new PeriodicJobRunnerService(
      lockRepo,
      [
        {
          jobName: 'EVENT_REMINDER_1H',
          intervalMs: 60_000,
          leaseDurationMs: 10_000,
          async run(ctx) {
            replicaABatches += 1;
            replicaABatch1Done.resolve();
            await releaseReplicaAAfterExpiry.promise;

            // Incluso si el servicio devolviera completed: true erróneamente, la pérdida real de renewLease bloquea markCompleted=true
            const renewed = await ctx.renewLease();
            if (!renewed) {
              return { processedCount: 1, completed: false, interruptedReason: 'lease_lost' };
            }
            replicaABatches += 1;
            return { processedCount: 2, completed: true };
          },
        },
      ],
      { workerId: 'replica-A', clock },
    );

    const replicaBEnteredRun = deferred<void>();
    const releaseReplicaBRun = deferred<void>();
    const runnerB = new PeriodicJobRunnerService(
      lockRepo,
      [
        {
          jobName: 'EVENT_REMINDER_1H',
          intervalMs: 60_000,
          leaseDurationMs: 30_000,
          async run() {
            replicaBBatches += 1;
            replicaBEnteredRun.resolve();
            await releaseReplicaBRun.promise;
            return { processedCount: 3, completed: true };
          },
        },
      ],
      { workerId: 'replica-B', clock },
    );

    const promiseA = runnerA.runDueJobs();
    await replicaABatch1Done.promise;
    const tokenA = lockRepo.inspect('EVENT_REMINDER_1H')?.lockToken;
    expect(tokenA).toBeTruthy();

    // Avanza el reloj tras vencerse el lease de replica-A y replica-B toma el lock
    nowMs += 15_000;
    const promiseB = runnerB.runDueJobs();
    await replicaBEnteredRun.promise;
    const tokenB = lockRepo.inspect('EVENT_REMINDER_1H')?.lockToken;
    expect(tokenB).toBeTruthy();
    expect(tokenB).not.toBe(tokenA);
    expect(lockRepo.inspect('EVENT_REMINDER_1H')?.lockedBy).toBe('replica-B');

    // Réplica A intenta continuar: detecta pérdida de lease, no procesa lote 2, no marca lastRunAt y NO puede liberar el lock de B
    releaseReplicaAAfterExpiry.resolve();
    const summaryA = await promiseA;
    expect(replicaABatches).toBe(1);
    expect(summaryA.executed).toBe(0);
    expect(summaryA.interrupted).toBe(1);
    expect(summaryA.results[0]).toMatchObject({
      jobName: 'EVENT_REMINDER_1H',
      status: 'interrupted',
      interruptedReason: 'lease_lost',
    });
    expect(lockRepo.inspect('EVENT_REMINDER_1H')?.lockedBy).toBe('replica-B');
    expect(lockRepo.inspect('EVENT_REMINDER_1H')?.lockToken).toBe(tokenB);
    expect(lockRepo.inspect('EVENT_REMINDER_1H')?.lastRunAt).toBeNull();

    // Réplica B completa limpiamente y registra lastRunAt
    releaseReplicaBRun.resolve();
    const summaryB = await promiseB;
    expect(replicaBBatches).toBe(1);
    expect(summaryB.executed).toBe(1);
    expect(lockRepo.inspect('EVENT_REMINDER_1H')?.lockedBy).toBeNull();
    expect(lockRepo.inspect('EVENT_REMINDER_1H')?.lastRunAt).toEqual(new Date(nowMs));
  });

  it('Escenarios A y E (sin throttling falso al perder lease ante nueva réplica): réplica A termina job tras vencimiento sin avanzar nextLocalEligibleAtMs ni alterar lock de B', async () => {
    let nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const clock = () => new Date(nowMs);
    const backingRepo = new InMemoryBackgroundJobLockRepository(clock);

    const replicaAEnteredRun = deferred<void>();
    const releaseReplicaARun = deferred<void>();
    const replicaBEnteredRun = deferred<void>();
    const releaseReplicaBRun = deferred<void>();

    let acquireCallsA = 0;
    const trackedRepoA: IBackgroundJobLockRepository = {
      async acquireLock(params) {
        acquireCallsA += 1;
        return backingRepo.acquireLock(params);
      },
      renewLock: (params) => backingRepo.renewLock(params),
      releaseLock: (params) => backingRepo.releaseLock(params),
    };

    const runnerA = new PeriodicJobRunnerService(
      trackedRepoA,
      [
        {
          jobName: 'EVENT_REMINDER_1H',
          intervalMs: 3_600_000,
          leaseDurationMs: 10_000,
          async run() {
            replicaAEnteredRun.resolve();
            await releaseReplicaARun.promise;
            return { processedCount: 2, completed: true };
          },
        },
      ],
      { workerId: 'replica-A', clock },
    );

    const runnerB = new PeriodicJobRunnerService(
      backingRepo,
      [
        {
          jobName: 'EVENT_REMINDER_1H',
          intervalMs: 3_600_000,
          leaseDurationMs: 30_000,
          async run() {
            replicaBEnteredRun.resolve();
            await releaseReplicaBRun.promise;
            return { processedCount: 1, completed: true };
          },
        },
      ],
      { workerId: 'replica-B', clock },
    );

    const promiseA = runnerA.runDueJobs();
    await replicaAEnteredRun.promise;

    // Expira lease de A; B adquiere el lock
    nowMs += 15_000;
    const promiseB = runnerB.runDueJobs();
    await replicaBEnteredRun.promise;
    const tokenB = backingRepo.inspect('EVENT_REMINDER_1H')?.lockToken;

    // A termina localmente con completed: true, pero PG rechaza releaseLock
    releaseReplicaARun.resolve();
    const summaryA = await promiseA;

    expect(summaryA).toEqual({
      executed: 0,
      interrupted: 1,
      skippedLockBusy: 0,
      skippedNotDue: 0,
      failed: 0,
      results: [
        {
          jobName: 'EVENT_REMINDER_1H',
          status: 'interrupted',
          processedCount: 2,
          interruptedReason: 'lease_lost',
        },
      ],
    });
    expect(backingRepo.inspect('EVENT_REMINDER_1H')?.lockedBy).toBe('replica-B');
    expect(backingRepo.inspect('EVENT_REMINDER_1H')?.lockToken).toBe(tokenB);
    expect(backingRepo.inspect('EVENT_REMINDER_1H')?.lastRunAt).toBeNull();

    // A no avanzó nextLocalEligibleAtMs: un intento inmediato de A sigue intentando acquireLock (observa lock_busy, NO not_due local)
    const beforeBAcquireCount = acquireCallsA;
    const nextTryA = await runnerA.runDueJobs();
    expect(acquireCallsA).toBe(beforeBAcquireCount + 1);
    expect(nextTryA.skippedLockBusy).toBe(1);
    expect(nextTryA.skippedNotDue).toBe(0);

    // B finaliza normalmente
    releaseReplicaBRun.resolve();
    const summaryB = await promiseB;
    expect(summaryB.executed).toBe(1);
    expect(backingRepo.inspect('EVENT_REMINDER_1H')?.lastRunAt).toEqual(new Date(nowMs));
  });

  it('Escenario B: releaseLock(markCompleted: true) se rechaza si el lease expiró aunque ninguna otra réplica haya reemplazado el token', async () => {
    let nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const clock = () => new Date(nowMs);
    const backingRepo = new InMemoryBackgroundJobLockRepository(clock);

    const logger: AppLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as AppLogger;

    let acquireCalls = 0;
    let simulateSlowRunOnce = true;
    const trackedRepo: IBackgroundJobLockRepository = {
      async acquireLock(params) {
        acquireCalls += 1;
        return backingRepo.acquireLock(params);
      },
      renewLock: (params) => backingRepo.renewLock(params),
      releaseLock: (params) => backingRepo.releaseLock(params),
    };

    const runner = new PeriodicJobRunnerService(
      trackedRepo,
      [
        {
          jobName: 'AUTO_ARCHIVE_EVENTS',
          intervalMs: 3_600_000,
          leaseDurationMs: 10_000,
          async run() {
            if (simulateSlowRunOnce) {
              simulateSlowRunOnce = false;
              // Simula pausa GC o ejecución lenta que supera leaseDurationMs exactamente en la frontera
              nowMs += 10_000;
            }
            return { processedCount: 4, completed: true };
          },
        },
      ],
      { workerId: 'worker-expired-same-token', clock, logger },
    );

    const first = await runner.runDueJobs();
    expect(first).toEqual({
      executed: 0,
      interrupted: 1,
      skippedLockBusy: 0,
      skippedNotDue: 0,
      failed: 0,
      results: [
        {
          jobName: 'AUTO_ARCHIVE_EVENTS',
          status: 'interrupted',
          processedCount: 4,
          interruptedReason: 'lease_lost',
        },
      ],
    });
    expect(backingRepo.inspect('AUTO_ARCHIVE_EVENTS')?.lastRunAt).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'periodic_job_completion_rejected' }),
      expect.any(String),
    );

    // No avanzó el throttling local: el siguiente ciclo vuelve a consultar acquireLock y logra completar
    const second = await runner.runDueJobs();
    expect(acquireCalls).toBe(2);
    expect(second.executed).toBe(1);
    expect(backingRepo.inspect('AUTO_ARCHIVE_EVENTS')?.lastRunAt).toEqual(new Date(nowMs));
  });

  it('Escenario C y D: liberación válida actualiza lastRunAt y throttling local; excepción en releaseLock impide marcar completado o avanzar throttling', async () => {
    let nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const clock = () => new Date(nowMs);
    const backingRepo = new InMemoryBackgroundJobLockRepository(clock);

    const logger: AppLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as AppLogger;

    let failReleaseOnce = true;
    let acquireCalls = 0;
    const repo: IBackgroundJobLockRepository = {
      async acquireLock(params) {
        acquireCalls += 1;
        return backingRepo.acquireLock(params);
      },
      renewLock: (params) => backingRepo.renewLock(params),
      async releaseLock(params) {
        if (failReleaseOnce) {
          failReleaseOnce = false;
          throw new Error('pg socket hang up postgres://user:secret@10.0.0.2:5432/db');
        }
        return backingRepo.releaseLock(params);
      },
    };

    const runner = new PeriodicJobRunnerService(
      repo,
      [
        {
          jobName: 'PURGE_AUDIT_LOGS',
          intervalMs: 3_600_000,
          leaseDurationMs: 30_000,
          async run() {
            return { processedCount: 5, completed: true };
          },
        },
      ],
      { workerId: 'worker-release-err', clock, logger },
    );

    // Escenario D: error de infraestructura en releaseLock -> NO marca completado, NO avanza throttling, log sanitizado
    const failedReleaseRun = await runner.runDueJobs();
    expect(failedReleaseRun).toEqual({
      executed: 0,
      interrupted: 1,
      skippedLockBusy: 0,
      skippedNotDue: 0,
      failed: 0,
      results: [
        {
          jobName: 'PURGE_AUDIT_LOGS',
          status: 'interrupted',
          processedCount: 5,
          interruptedReason: 'lease_lost',
        },
      ],
    });
    expect(backingRepo.inspect('PURGE_AUDIT_LOGS')?.lastRunAt).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'periodic_job_unlock_error',
        error: expect.stringContaining('[redacted-credentials]'),
      }),
      expect.any(String),
    );

    // Siguiente tick tras vencer lease del intento fallido reintenta acquireLock (no suprimido por throttling local)
    nowMs += 31_000;
    const validRun = await runner.runDueJobs();
    expect(acquireCalls).toBe(2);
    expect(validRun.executed).toBe(1);
    expect(backingRepo.inspect('PURGE_AUDIT_LOGS')?.lastRunAt).toEqual(new Date(nowMs));

    // Escenario C: dentro del intervalMs, throttling local responde not_due SIN volver a consultar acquireLock
    nowMs += 10_000;
    const throttledRun = await runner.runDueJobs();
    expect(acquireCalls).toBe(2);
    expect(throttledRun).toEqual({
      executed: 0,
      interrupted: 0,
      skippedLockBusy: 0,
      skippedNotDue: 1,
      failed: 0,
      results: [
        {
          jobName: 'PURGE_AUDIT_LOGS',
          status: 'not_due',
          processedCount: 0,
        },
      ],
    });
  });
});

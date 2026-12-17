import { describe, expect, it } from 'vitest';
import { buildApp, type AppContainer } from '../../../src/app';
import { loadConfig } from '../../../src/config/env';
import {
  InProcessWorkerScheduler,
  OutboxProcessorService,
  PeriodicJobRunnerService,
  type IBackgroundJobLockRepository,
  type IOutboxEmailSender,
  type OutboxSendContext,
} from '../../../src/modules/notifications';
import { OutboxRetryPolicy } from '../../../src/modules/notifications/services/outbox-retry-policy';
import { InMemoryNotificationRepository } from '../support/fixtures';

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('InProcessWorkerScheduler & Fastify Lifecycle (PR-3.4)', () => {
  it('integra arranque en onReady y apagado ordenado en onClose esperando operaciones DB antes de container.dispose()', async () => {
    const repo = new InMemoryNotificationRepository({ workerId: 'worker-lifecycle' });
    await repo.createOutboxMessage({
      recipientId: 'u-close',
      destination: 'u-close@escuelaing.edu.co',
      subject: 'Prueba cierre',
      content: 'Mensaje de cierre ordenado',
    });

    const events: string[] = [];
    const sendStarted = deferred();
    const releaseDbFinalize = deferred();

    const origMarkProcessed = repo.markOutboxProcessed.bind(repo);
    repo.markOutboxProcessed = async (id, claimToken, workerId) => {
      events.push('db_finalize_started');
      await releaseDbFinalize.promise;
      const result = await origMarkProcessed(id, claimToken, workerId);
      events.push('db_finalize_completed');
      return result;
    };

    const processor = new OutboxProcessorService(
      repo,
      {
        send: async () => {
          events.push('http_send_done');
          sendStarted.resolve();
        },
      },
      { workerId: 'worker-lifecycle', concurrency: 1 },
    );

    const scheduler = new InProcessWorkerScheduler(processor, {
      initialDelayMs: 5,
      pollIntervalMs: 50,
      shutdownDrainTimeoutMs: 5_000,
    });

    const testConfig = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/testdb',
      JWT_SECRET: 'secreto_jwt_suficiente_para_pruebas_unitarias',
    });

    const app = await buildApp(testConfig, (): AppContainer => ({
      modules: [],
      backgroundWorker: scheduler,
      dispose: async () => {
        events.push('container_dispose_called');
      },
    }));

    await app.ready();
    expect(scheduler.isRunning()).toBe(true);

    // Espera a que el ciclo ejecute HTTP y entre en markOutboxProcessed bloqueado en BD.
    await sendStarted.promise;
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toContain('db_finalize_started');

    // Dispara app.close(): debe detener scheduler sin cerrar Prisma hasta que db_finalize_completed termine.
    let closeSettled = false;
    const closePromise = app.close().then(() => {
      closeSettled = true;
    });

    await new Promise((r) => setTimeout(r, 25));
    expect(closeSettled).toBe(false);
    expect(events).not.toContain('container_dispose_called');

    releaseDbFinalize.resolve();
    await closePromise;

    expect(closeSettled).toBe(true);
    expect(scheduler.isRunning()).toBe(false);
    expect(scheduler.hasInFlightCycle()).toBe(false);
    expect(events).toEqual([
      'http_send_done',
      'db_finalize_started',
      'db_finalize_completed',
      'container_dispose_called',
    ]);
  });

  it('mantiene ejecución single-flight (sin ciclos solapados) y sobrevive errores transitorios de BD entre ticks', async () => {
    const repo = new InMemoryNotificationRepository({ workerId: 'worker-sf' });
    await repo.createOutboxMessage({
      recipientId: 'u-sf',
      destination: 'sf@escuelaing.edu.co',
      subject: 'Single flight',
      content: 'No debe solapar',
    });

    let cycleCalls = 0;
    let activeSends = 0;
    let maxActiveSends = 0;
    const firstStarted = deferred();
    const releaseFirst = deferred();

    const origFind = repo.findPendingOutboxMessages.bind(repo);
    repo.findPendingOutboxMessages = async (limit, wId) => {
      cycleCalls++;
      if (cycleCalls === 1) {
        throw new Error('Transient PG pool exhaustion');
      }
      return origFind(limit, wId);
    };

    const sender: IOutboxEmailSender = {
      send: async () => {
        activeSends++;
        maxActiveSends = Math.max(maxActiveSends, activeSends);
        firstStarted.resolve();
        await releaseFirst.promise;
        activeSends--;
      },
    };

    const scheduler = new InProcessWorkerScheduler(
      new OutboxProcessorService(repo, sender, { workerId: 'worker-sf', concurrency: 1 }),
      { initialDelayMs: 5, pollIntervalMs: 15, busyPollDelayMs: 5 },
    );

    scheduler.start();
    // Tick 1 falla en findPendingOutboxMessages; Tick 2 debe ejecutarse limpiamente y abrir envío.
    await firstStarted.promise;
    await new Promise((r) => setTimeout(r, 40));
    expect(maxActiveSends).toBe(1);

    releaseFirst.resolve();
    await scheduler.stop();
    expect(repo.outbox).toHaveLength(0);
  });

  it('aborta HTTP colgado solo tras shutdownDrainTimeoutMs durante stop() manteniendo drenado ordenado', async () => {
    const repo = new InMemoryNotificationRepository({ workerId: 'worker-drain-timeout' });
    await repo.createOutboxMessage({
      recipientId: 'u-hang',
      destination: 'hang@escuelaing.edu.co',
      subject: 'Slow HTTP',
      content: 'Se abortará al vencer drain timeout',
    });

    let signalWasAborted = false;
    const sendStarted = deferred();
    const processor = new OutboxProcessorService(
      repo,
      {
        send: async (_to, _s, _b, ctx?: OutboxSendContext) => {
          sendStarted.resolve();
          await new Promise<void>((_, reject) => {
            ctx?.signal.addEventListener(
              'abort',
              () => {
                signalWasAborted = true;
                reject(new Error('Aborted during shutdown'));
              },
              { once: true },
            );
          });
        },
      },
      {
        workerId: 'worker-drain-timeout',
        sendTimeoutMs: 5_000,
        retryPolicy: new OutboxRetryPolicy({ random: () => 0 }),
      },
    );

    const scheduler = new InProcessWorkerScheduler(processor, {
      initialDelayMs: 0,
      pollIntervalMs: 5_000,
      shutdownDrainTimeoutMs: 60,
    });

    scheduler.start();
    await sendStarted.promise;

    await scheduler.stop();
    expect(signalWasAborted).toBe(true);
    expect(scheduler.hasInFlightCycle()).toBe(false);
    expect(repo.outbox).toHaveLength(1);
    expect(repo.outbox[0]).toMatchObject({ status: 'PENDIENTE', retryCount: 1 });
  });

  it('al iniciar stop() detiene de inmediato nuevos envíos en cola sin abortar HTTP ya en curso y espera persistencia antes de dispose()', async () => {
    const repo = new InMemoryNotificationRepository({ workerId: 'worker-stop-drain' });
    for (let i = 1; i <= 4; i++) {
      await repo.createOutboxMessage({
        recipientId: `u-q-${i}`,
        destination: `q${i}@escuelaing.edu.co`,
        subject: `Queued ${i}`,
        content: `Body ${i}`,
      });
    }

    const events: string[] = [];
    const sentIds: string[] = [];
    const send1Started = deferred();
    const send2Started = deferred();
    const releaseInFlightHttp = deferred();
    let httpSignalAborted = false;

    const origMarkProcessed = repo.markOutboxProcessed.bind(repo);
    repo.markOutboxProcessed = async (id, claimToken, wId) => {
      events.push(`db_persist:${id}`);
      return origMarkProcessed(id, claimToken, wId);
    };

    const processor = new OutboxProcessorService(
      repo,
      {
        send: async (_to, _s, _b, ctx?: OutboxSendContext) => {
          const outboxId = ctx?.outboxId ?? '';
          sentIds.push(outboxId);
          events.push(`http_start:${outboxId}`);
          ctx?.signal.addEventListener('abort', () => {
            httpSignalAborted = true;
          });
          if (sentIds.length === 1) send1Started.resolve();
          if (sentIds.length === 2) send2Started.resolve();
          await releaseInFlightHttp.promise;
          events.push(`http_end:${outboxId}`);
        },
      },
      { workerId: 'worker-stop-drain', concurrency: 2, sendTimeoutMs: 5_000 },
    );

    const scheduler = new InProcessWorkerScheduler(processor, {
      initialDelayMs: 0,
      pollIntervalMs: 5_000,
      batchSize: 10,
      concurrency: 2,
      shutdownDrainTimeoutMs: 5_000,
    });

    const app = await buildApp(
      loadConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/testdb',
        JWT_SECRET: 'secreto_jwt_suficiente_para_pruebas_unitarias',
      }),
      (): AppContainer => ({
        modules: [],
        backgroundWorker: scheduler,
        dispose: async () => {
          events.push('prisma_disconnect');
        },
      }),
    );

    await app.ready();
    await Promise.all([send1Started.promise, send2Started.promise]);

    // Inicia stop()/app.close() mientras 1 y 2 siguen en HTTP y 3 y 4 siguen en cola.
    let closed = false;
    const closePromise = app.close().then(() => {
      closed = true;
    });
    await new Promise((r) => setTimeout(r, 25));

    // HTTP en curso NO debe haberse abortado prematuramente y Prisma aún no puede desconectarse.
    expect(httpSignalAborted).toBe(false);
    expect(closed).toBe(false);
    expect(events).not.toContain('prisma_disconnect');

    releaseInFlightHttp.resolve();
    await closePromise;

    expect(closed).toBe(true);
    expect(httpSignalAborted).toBe(false);
    // Solo 1 y 2 completaron envío y persistencia antes de prisma_disconnect; 3 y 4 jamás iniciaron envío.
    expect(sentIds).toEqual(['outbox-1', 'outbox-2']);
    expect(repo.outbox.map((m) => [m.id, m.status])).toEqual([
      ['outbox-3', 'EN_PROCESO'],
      ['outbox-4', 'EN_PROCESO'],
    ]);
    const disconnectIdx = events.indexOf('prisma_disconnect');
    expect(disconnectIdx).toBeGreaterThan(events.indexOf('db_persist:outbox-1'));
    expect(disconnectIdx).toBeGreaterThan(events.indexOf('db_persist:outbox-2'));
  });

  it('espera la finalización ordenada de jobs periódicos en curso antes de container.dispose() durante app.close() (PR-3.6)', async () => {
    const repo = new InMemoryNotificationRepository({ workerId: 'worker-periodic-drain' });
    const processor = new OutboxProcessorService(
      repo,
      { send: async () => {} },
      { workerId: 'worker-periodic-drain', concurrency: 1 },
    );

    const events: string[] = [];
    const jobStarted = deferred();
    const releaseJob = deferred();

    const lockRepo: IBackgroundJobLockRepository = {
      async acquireLock(params) {
        return {
          jobName: params.jobName,
          lockedBy: params.workerId,
          lockToken: 'tok-1',
          lockedUntil: new Date(Date.now() + params.leaseDurationMs),
          lastRunAt: null,
        };
      },
      async renewLock() {
        return true;
      },
      async releaseLock() {
        events.push('periodic_lock_released');
        return true;
      },
    };

    const periodicRunner = new PeriodicJobRunnerService(
      lockRepo,
      [
        {
          jobName: 'EVENT_REMINDER_1H',
          intervalMs: 60_000,
          leaseDurationMs: 30_000,
          async run() {
            events.push('periodic_job_started');
            jobStarted.resolve();
            await releaseJob.promise;
            events.push('periodic_job_finished');
            return { processedCount: 1, completed: true };
          },
        },
      ],
      { workerId: 'worker-periodic-drain' },
    );

    const scheduler = new InProcessWorkerScheduler(processor, {
      initialDelayMs: 5,
      pollIntervalMs: 50,
      shutdownDrainTimeoutMs: 5_000,
      periodicJobRunner: periodicRunner,
    });

    const app = await buildApp(
      loadConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/testdb',
        JWT_SECRET: 'secreto_jwt_suficiente_para_pruebas_unitarias',
      }),
      (): AppContainer => ({
        modules: [],
        backgroundWorker: scheduler,
        dispose: async () => {
          events.push('prisma_disconnect');
        },
      }),
    );

    await app.ready();
    await jobStarted.promise;

    let closeSettled = false;
    const closePromise = app.close().then(() => {
      closeSettled = true;
    });
    await new Promise((r) => setTimeout(r, 25));

    expect(closeSettled).toBe(false);
    expect(events).not.toContain('prisma_disconnect');

    releaseJob.resolve();
    await closePromise;

    expect(closeSettled).toBe(true);
    expect(await scheduler.runPeriodicJobsOnce()).toBeNull();
    const disconnectIdx = events.indexOf('prisma_disconnect');
    expect(disconnectIdx).toBeGreaterThan(events.indexOf('periodic_job_finished'));
    expect(disconnectIdx).toBeGreaterThan(events.indexOf('periodic_lock_released'));
  });

  it('Escenario D: al cerrar Fastify propaga stopSignal al job periódico en curso, drena lote activo sin abortarlo prematuramente, impide lote 2, libera lock sin completar y desconecta Prisma al final', async () => {
    const repo = new InMemoryNotificationRepository({ workerId: 'worker-scenario-d' });
    const processor = new OutboxProcessorService(
      repo,
      { send: async () => {} },
      { workerId: 'worker-scenario-d', concurrency: 1 },
    );

    const events: string[] = [];
    const releaseMarkCalls: boolean[] = [];
    const batch0Started = deferred();
    const releaseBatch0 = deferred();
    let batchesExecuted = 0;

    const lockRepo: IBackgroundJobLockRepository = {
      async acquireLock(params) {
        return {
          jobName: params.jobName,
          lockedBy: params.workerId,
          lockToken: 'tok-scenario-d',
          lockedUntil: new Date(Date.now() + params.leaseDurationMs),
          lastRunAt: null,
        };
      },
      async renewLock() {
        return true;
      },
      async releaseLock(params) {
        releaseMarkCalls.push(params.markCompleted);
        events.push('periodic_lock_released');
        return true;
      },
    };

    const periodicRunner = new PeriodicJobRunnerService(
      lockRepo,
      [
        {
          jobName: 'EVENT_REMINDER_1H',
          intervalMs: 60_000,
          leaseDurationMs: 30_000,
          async run(ctx) {
            for (let batch = 0; batch < 2; batch += 1) {
              if (ctx.stopSignal.aborted || ctx.signal.aborted) {
                events.push('next_batch_blocked_by_stop_signal');
                return {
                  processedCount: batchesExecuted,
                  completed: false,
                  interruptedReason: 'aborted',
                };
              }
              batchesExecuted += 1;
              events.push(`batch${batch}_db_started`);
              if (batch === 0) {
                batch0Started.resolve();
                await releaseBatch0.promise;
                // No debe abortarse prematuramente signal mientras drena dentro de shutdownDrainTimeoutMs
                expect(ctx.signal.aborted).toBe(false);
                expect(ctx.stopSignal.aborted).toBe(true);
              }
              events.push(`batch${batch}_db_completed`);
            }
            return { processedCount: batchesExecuted, completed: true };
          },
        },
      ],
      { workerId: 'worker-scenario-d' },
    );

    const scheduler = new InProcessWorkerScheduler(processor, {
      initialDelayMs: 5,
      pollIntervalMs: 50,
      shutdownDrainTimeoutMs: 5_000,
      periodicJobRunner: periodicRunner,
    });

    const app = await buildApp(
      loadConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/testdb',
        JWT_SECRET: 'secreto_jwt_suficiente_para_pruebas_unitarias',
      }),
      (): AppContainer => ({
        modules: [],
        backgroundWorker: scheduler,
        dispose: async () => {
          events.push('prisma_disconnect');
        },
      }),
    );

    await app.ready();
    await batch0Started.promise;

    let closeSettled = false;
    const closePromise = app.close().then(() => {
      closeSettled = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(closeSettled).toBe(false);
    expect(events).not.toContain('prisma_disconnect');

    releaseBatch0.resolve();
    await closePromise;

    expect(closeSettled).toBe(true);
    expect(batchesExecuted).toBe(1);
    expect(releaseMarkCalls).toEqual([false]);
    expect(events).toEqual([
      'batch0_db_started',
      'batch0_db_completed',
      'next_batch_blocked_by_stop_signal',
      'periodic_lock_released',
      'prisma_disconnect',
    ]);
  });
});

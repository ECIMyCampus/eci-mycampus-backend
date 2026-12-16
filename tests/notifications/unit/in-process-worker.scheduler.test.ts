import { describe, expect, it } from 'vitest';
import { buildApp, type AppContainer } from '../../../src/app';
import { loadConfig } from '../../../src/config/env';
import {
  InProcessWorkerScheduler,
  OutboxProcessorService,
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
});

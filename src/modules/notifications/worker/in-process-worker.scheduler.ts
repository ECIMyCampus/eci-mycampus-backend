import type { AppLogger } from '../../../shared/utils/logger';
import type { OutboxCycleResult, OutboxProcessorService } from '../services/outbox-processor.service';
import { sanitizeOutboxErrorMessage } from '../services/outbox-retry-policy';

export interface InProcessWorkerSchedulerOptions {
  pollIntervalMs?: number;
  busyPollDelayMs?: number;
  initialDelayMs?: number;
  batchSize?: number;
  sweepBatchSize?: number;
  concurrency?: number;
  shutdownDrainTimeoutMs?: number;
  logger?: AppLogger;
}

/**
 * Single-flight in-process Transactional Outbox scheduler bound to Fastify's `onReady` / `onClose`
 * lifecycle (`MC-NOT-RF-02`, `MC-RNF-14`, `D-48`, `DEC-001`).
 */
export class InProcessWorkerScheduler {
  private readonly pollIntervalMs: number;
  private readonly busyPollDelayMs: number;
  private readonly initialDelayMs: number;
  private readonly batchSize: number;
  private readonly sweepBatchSize: number;
  private readonly concurrency: number;
  private readonly shutdownDrainTimeoutMs: number;
  private readonly logger?: AppLogger;

  private started = false;
  private stopping = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private activeCyclePromise: Promise<OutboxCycleResult> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopDispatchAbortController = new AbortController();
  private httpAbortController = new AbortController();
  private heartbeatAbortController = new AbortController();

  constructor(
    private readonly processor: OutboxProcessorService,
    options: InProcessWorkerSchedulerOptions = {},
  ) {
    this.pollIntervalMs = Math.max(50, Math.trunc(options.pollIntervalMs ?? 5_000));
    this.busyPollDelayMs = Math.max(10, Math.trunc(options.busyPollDelayMs ?? 250));
    this.initialDelayMs = Math.max(0, Math.trunc(options.initialDelayMs ?? 50));
    this.batchSize = Math.max(1, Math.min(20, Math.trunc(options.batchSize ?? 10)));
    this.sweepBatchSize = Math.max(1, Math.min(50, Math.trunc(options.sweepBatchSize ?? 20)));
    this.concurrency = Math.max(1, Math.min(5, Math.trunc(options.concurrency ?? 4)));
    this.shutdownDrainTimeoutMs = Math.max(50, Math.trunc(options.shutdownDrainTimeoutMs ?? 10_000));
    this.logger = options.logger;
  }

  start(): void {
    if (this.started || this.stopping) {
      return;
    }

    this.started = true;
    this.stopDispatchAbortController = new AbortController();
    this.httpAbortController = new AbortController();
    this.heartbeatAbortController = new AbortController();

    this.logger?.info(
      {
        workerId: this.processor.getWorkerId(),
        pollIntervalMs: this.pollIntervalMs,
        batchSize: this.batchSize,
        concurrency: this.concurrency,
        outcome: 'worker_started',
      },
      'Started in-process Transactional Outbox scheduler',
    );

    this.scheduleNextTick(this.initialDelayMs);
  }

  hasInFlightCycle(): boolean {
    return this.activeCyclePromise !== null;
  }

  isRunning(): boolean {
    return this.started && !this.stopping;
  }

  /**
   * Executes one single-flight sweep + claim/dispatch cycle cleanly.
   * Safe to invoke directly in deterministic integration tests.
   */
  async runOnce(): Promise<OutboxCycleResult> {
    if (this.activeCyclePromise) {
      return this.activeCyclePromise;
    }

    const cyclePromise = this.executeSingleCycle();
    this.activeCyclePromise = cyclePromise;
    try {
      return await cyclePromise;
    } finally {
      if (this.activeCyclePromise === cyclePromise) {
        this.activeCyclePromise = null;
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    this.stopping = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }

    // Immediately stop starting new queued dispatches and heartbeat extensions,
    // without prematurely aborting already in-flight HTTP requests before drain timeout.
    this.stopDispatchAbortController.abort(new Error('Scheduler shutting down: stop dispatching new items'));
    this.heartbeatAbortController.abort(new Error('Scheduler shutting down'));

    if (this.activeCyclePromise) {
      const drainTimer = setTimeout(() => {
        this.httpAbortController.abort(new Error('Worker shutdown HTTP drain timeout exceeded'));
      }, this.shutdownDrainTimeoutMs);

      try {
        // Always await the active cycle (including any in-flight DB operations bounded by statement_timeout)
        // before resolving so `container.dispose()` / `prisma.$disconnect()` never races with open queries.
        await Promise.allSettled([this.activeCyclePromise]);
      } finally {
        clearTimeout(drainTimer);
      }
    }

    if (this.started) {
      this.logger?.info(
        {
          workerId: this.processor.getWorkerId(),
          outcome: 'worker_stopped',
        },
        'Stopped in-process Transactional Outbox scheduler',
      );
    }
    this.started = false;
  }

  private scheduleNextTick(delayMs: number): void {
    if (this.stopping || this.pollTimer) {
      return;
    }

    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (this.stopping) {
        return;
      }
      void this.tick();
    }, delayMs);
  }

  private async tick(): Promise<void> {
    let nextDelayMs = this.pollIntervalMs;
    try {
      const result = await this.runOnce();
      if (!result.abortedByHeartbeat && result.claimed >= this.batchSize) {
        nextDelayMs = this.busyPollDelayMs;
      }
    } catch (err: unknown) {
      this.logger?.error(
        {
          workerId: this.processor.getWorkerId(),
          errorName: err instanceof Error ? err.name : 'Error',
          error: sanitizeOutboxErrorMessage(err instanceof Error ? err.message : 'Outbox cycle failure'),
          outcome: 'worker_cycle_error',
        },
        'In-process Outbox worker cycle failed; will retry on next poll tick',
      );
    }

    if (!this.stopping) {
      this.scheduleNextTick(nextDelayMs);
    }
  }

  private async executeSingleCycle(): Promise<OutboxCycleResult> {
    if (this.stopping) {
      return { claimed: 0, processed: 0, failed: 0, abortedByHeartbeat: false };
    }

    await this.processor.recoverExpiredLeases(this.sweepBatchSize);

    if (this.stopping) {
      return { claimed: 0, processed: 0, failed: 0, abortedByHeartbeat: false };
    }

    return this.processor.runCycle(this.batchSize, {
      signal: this.httpAbortController.signal,
      stopDispatchSignal: this.stopDispatchAbortController.signal,
      heartbeatStopSignal: this.heartbeatAbortController.signal,
      concurrency: this.concurrency,
    });
  }
}

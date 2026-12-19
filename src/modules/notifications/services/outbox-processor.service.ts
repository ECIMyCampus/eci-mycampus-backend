import { randomUUID } from 'node:crypto';
import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { AppLogger } from '../../../shared/utils/logger';
import {
  formatTraceparent,
  isValidTraceparent,
  runWithCorrelationContext,
} from '../../../shared/utils/request-context';
import type {
  INotificationRepository,
  OutboxMessage,
  RecoveredOutboxLease,
} from '../repositories/notification.repository';
import { OutboxDeliveryError, OutboxRetryPolicy, sanitizeOutboxErrorMessage } from './outbox-retry-policy';

export interface OutboxSendContext {
  outboxId: string;
  eventType: string;
  idempotencyKey: string;
  traceparent: string | null;
  createdAt?: Date;
  signal: AbortSignal;
}

export interface IOutboxEmailSender {
  send(to: string, subject: string, body: string, context?: OutboxSendContext): Promise<void>;
}

export interface OutboxProcessorOptions {
  workerId?: string;
  concurrency?: number;
  heartbeatIntervalMs?: number;
  sendTimeoutMs?: number;
  retryPolicy?: OutboxRetryPolicy;
  logger?: AppLogger;
}

export interface OutboxCycleResult {
  claimed: number;
  processed: number;
  failed: number;
  abortedByHeartbeat: boolean;
}

function createAbortControllerForSend(
  timeoutMs: number,
  shutdownSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();

  const onShutdownAbort = () => {
    controller.abort(shutdownSignal?.reason ?? new Error('Outbox send aborted'));
  };

  if (shutdownSignal?.aborted) {
    controller.abort(shutdownSignal.reason ?? new Error('Outbox send aborted'));
  } else if (shutdownSignal) {
    shutdownSignal.addEventListener('abort', onShutdownAbort, { once: true });
  }

  const timer = setTimeout(() => {
    const err = new Error(`Outbox email send exceeded ${timeoutMs} ms`);
    err.name = 'TimeoutError';
    controller.abort(err);
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (shutdownSignal) {
        shutdownSignal.removeEventListener('abort', onShutdownAbort);
      }
    },
  };
}

/**
 * Processes Transactional Outbox messages (`MC-NOT-RF-02`, `MC-NOT-RF-03`, `MC-RNF-13`, `MC-RNF-14`).
 *
 * Delivery guarantee: strict `(lockedBy, claimToken)`-fenced state persistence in PostgreSQL paired
 * with **at-least-once** external delivery (no distributed exactly-once across HTTPS).
 * - Claim, heartbeat, sweeper, and final updates run in short database transactions and commit
 *   before any external network I/O so no PgBouncer `:6432` connections remain held across HTTP calls.
 * - Long-running batches preserve lease ownership via a fenced fail-closed batch heartbeat; if
 *   heartbeat renewal fails, unstarted queued items are aborted before dispatch while in-flight
 *   HTTP requests finish cleanly under strict fencing.
 */
export class OutboxProcessorService {
  private readonly workerId: string;
  private readonly concurrency: number;
  private readonly heartbeatIntervalMs: number;
  private readonly sendTimeoutMs: number;
  private readonly retryPolicy: OutboxRetryPolicy;
  private readonly logger?: AppLogger;

  constructor(
    private readonly notificationRepository: INotificationRepository,
    private readonly emailSender?: IOutboxEmailSender,
    options: OutboxProcessorOptions = {},
  ) {
    const repoWorkerId = (notificationRepository as { getWorkerId?: () => string }).getWorkerId?.();
    this.workerId = options.workerId?.trim() || repoWorkerId || `worker:${randomUUID().slice(0, 8)}`;
    this.concurrency = Math.max(1, Math.min(5, Math.trunc(options.concurrency ?? 1)));
    this.heartbeatIntervalMs = Math.max(0, Math.trunc(options.heartbeatIntervalMs ?? 10_000));
    this.sendTimeoutMs = Math.max(100, Math.min(5_000, Math.trunc(options.sendTimeoutMs ?? 5_000)));
    this.retryPolicy = options.retryPolicy ?? new OutboxRetryPolicy();
    this.logger = options.logger;
  }

  getWorkerId(): string {
    return this.workerId;
  }

  async recoverExpiredLeases(limit = 20): Promise<RecoveredOutboxLease[]> {
    if (typeof this.notificationRepository.recoverExpiredOutboxLeases !== 'function') {
      return [];
    }

    const recovered = await this.notificationRepository.recoverExpiredOutboxLeases({
      limit,
      retryPolicy: this.retryPolicy,
    });

    for (const item of recovered) {
      this.logger?.warn(
        {
          outboxId: item.id,
          eventType: item.eventType,
          workerId: this.workerId,
          status: item.status,
          retryCount: item.retryCount,
          nextRetryAt: item.nextRetryAt?.toISOString() ?? null,
          reason: item.reason,
          outcome: 'lease_recovered',
        },
        'Recovered expired Transactional Outbox lease',
      );
    }

    return recovered;
  }

  async processPendingMessages(limit = 10): Promise<{ processed: number; failed: number }> {
    const result = await this.runCycle(limit);
    return {
      processed: result.processed,
      failed: result.failed,
    };
  }

  async runCycle(
    limit = 10,
    cycleOptions: {
      /** Aborts already in-flight HTTP calls on hard drain timeout expiration. */
      signal?: AbortSignal;
      /** Immediately stops claiming/starting new items in the queue without aborting active HTTP calls. */
      stopDispatchSignal?: AbortSignal;
      heartbeatStopSignal?: AbortSignal;
      concurrency?: number;
    } = {},
  ): Promise<OutboxCycleResult> {
    if (cycleOptions.signal?.aborted || cycleOptions.stopDispatchSignal?.aborted) {
      return { claimed: 0, processed: 0, failed: 0, abortedByHeartbeat: false };
    }

    const messages = await this.notificationRepository.findPendingOutboxMessages(limit, this.workerId);
    if (messages.length === 0 || cycleOptions.signal?.aborted || cycleOptions.stopDispatchSignal?.aborted) {
      return { claimed: messages.length, processed: 0, failed: 0, abortedByHeartbeat: false };
    }

    const activeClaims = new Map<string, string>();
    for (const msg of messages) {
      if (msg.claimToken) {
        activeClaims.set(msg.id, msg.claimToken);
      }
    }
    const lostLeaseIds = new Set<string>();

    let heartbeatFailed = false;
    let heartbeatStopped = false;
    let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
    let activeHeartbeatPromise: Promise<void> | null = null;

    const stopHeartbeat = () => {
      heartbeatStopped = true;
      if (heartbeatTimer) {
        clearTimeout(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const onExternalStop = () => {
      stopHeartbeat();
    };
    if (cycleOptions.heartbeatStopSignal?.aborted) {
      stopHeartbeat();
    } else if (cycleOptions.heartbeatStopSignal) {
      cycleOptions.heartbeatStopSignal.addEventListener('abort', onExternalStop, { once: true });
    }

    const shouldStopDispatch = () =>
      Boolean(cycleOptions.stopDispatchSignal?.aborted || cycleOptions.signal?.aborted || heartbeatFailed);

    const scheduleHeartbeat = () => {
      if (
        heartbeatStopped ||
        shouldStopDispatch() ||
        activeClaims.size === 0 ||
        this.heartbeatIntervalMs <= 0 ||
        typeof this.notificationRepository.renewOutboxLeases !== 'function'
      ) {
        return;
      }

      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = null;
        if (heartbeatStopped || heartbeatFailed || activeClaims.size === 0) {
          return;
        }

        const snapshot = [...activeClaims.entries()].map(([id, claimToken]) => ({ id, claimToken }));
        const renewFn = this.notificationRepository.renewOutboxLeases!;
        const hbPromise = (async () => {
          try {
            const renewedIds = await renewFn(snapshot, this.workerId);
            const renewedSet = new Set(renewedIds);
            for (const entry of snapshot) {
              if (!renewedSet.has(entry.id)) {
                activeClaims.delete(entry.id);
                lostLeaseIds.add(entry.id);
                this.logger?.warn(
                  {
                    outboxId: entry.id,
                    workerId: this.workerId,
                    outcome: 'lease_lost_in_heartbeat',
                  },
                  'Outbox lease was not renewed and will not be dispatched',
                );
              }
            }
          } catch (err: unknown) {
            // Fail-closed: halt future dispatches in this batch while allowing already-sent HTTP requests to settle.
            heartbeatFailed = true;
            activeClaims.clear();
            stopHeartbeat();
            this.logger?.error(
              {
                workerId: this.workerId,
                errorName: err instanceof Error ? err.name : 'Error',
                error: sanitizeOutboxErrorMessage(err instanceof Error ? err.message : 'Heartbeat renewal failed'),
                outcome: 'batch_aborted_heartbeat_failed',
              },
              'Outbox batch heartbeat failed; aborting remaining queued dispatches',
            );
          }
        })();

        const trackedHeartbeat = hbPromise.finally(() => {
          if (activeHeartbeatPromise === trackedHeartbeat) {
            activeHeartbeatPromise = null;
          }
        });
        activeHeartbeatPromise = trackedHeartbeat;

        void trackedHeartbeat.then(() => {
          if (!heartbeatStopped && !heartbeatFailed && activeClaims.size > 0) {
            scheduleHeartbeat();
          }
        });
      }, this.heartbeatIntervalMs);
    };

    scheduleHeartbeat();

    let processed = 0;
    let failed = 0;
    let cursor = 0;
    const workerCount = Math.max(
      1,
      Math.min(5, Math.trunc(cycleOptions.concurrency ?? this.concurrency), messages.length),
    );

    const tracer = trace.getTracer('eci-mycampus.outbox-worker');

    const processSingleItem = async (msg: OutboxMessage): Promise<void> => {
      if (shouldStopDispatch() || lostLeaseIds.has(msg.id)) {
        activeClaims.delete(msg.id);
        return;
      }

      const persistedTraceparent = isValidTraceparent(msg.traceparent)
        ? msg.traceparent!.trim().toLowerCase()
        : null;
      const parentContext = persistedTraceparent
        ? propagation.extract(context.active(), { traceparent: persistedTraceparent })
        : context.active();

      await tracer.startActiveSpan(
        'outbox.process',
        {
          kind: SpanKind.CONSUMER,
          attributes: {
            'messaging.system': 'postgresql_outbox',
            'messaging.operation': 'process',
            'outbox.id': msg.id,
            'outbox.event_type': msg.eventType ?? 'GENERIC_NOTIFICATION',
            'outbox.channel': msg.channel,
            'outbox.attempt': msg.retryCount + 1,
            'outbox.worker_id': this.workerId,
          },
        },
        parentContext,
        async (span) => {
          const spanContext = span.spanContext();
          const spanTraceparent = formatTraceparent(
            spanContext.traceId,
            spanContext.spanId,
            spanContext.traceFlags,
          );
          // Preserve the persisted parent traceparent when no active OTel SDK tracer is registered (noop span).
          const effectiveTraceparent =
            spanTraceparent !== persistedTraceparent && persistedTraceparent && !trace.getSpanContext(parentContext)?.traceId
              ? persistedTraceparent
              : persistedTraceparent && spanContext.traceId !== persistedTraceparent.split('-')[1]
                ? persistedTraceparent
                : spanTraceparent;

          try {
            await runWithCorrelationContext({ traceparent: effectiveTraceparent }, async () => {
              let current: OutboxMessage | null;
              try {
                current = await this.notificationRepository.claimOutboxMessageForDelivery(
                  msg.id,
                  msg.claimToken ?? undefined,
                  this.workerId,
                );
              } catch (err: unknown) {
                activeClaims.delete(msg.id);
                span.setStatus({ code: SpanStatusCode.ERROR, message: 'claim_verification_error' });
                this.logger?.error(
                  {
                    outboxId: msg.id,
                    eventType: msg.eventType ?? 'GENERIC_NOTIFICATION',
                    workerId: this.workerId,
                    traceparent: effectiveTraceparent,
                    error: sanitizeOutboxErrorMessage(err instanceof Error ? err.message : 'Claim verification failed'),
                    outcome: 'claim_verification_error',
                  },
                  'Failed pre-delivery claim check; leaving item for sweeper recovery',
                );
                return;
              }

              if (!current || shouldStopDispatch() || lostLeaseIds.has(current.id)) {
                activeClaims.delete(msg.id);
                return;
              }

              const activeClaimToken = current.claimToken ?? undefined;
              const startedAtMs = Date.now();
              const queueAgeMs = current.createdAt ? Math.max(0, startedAtMs - current.createdAt.getTime()) : null;

              try {
                if (current.channel !== 'EMAIL') {
                  // Never mark non-EMAIL or unsupported outbox rows as ENVIADO silently.
                  const evaluation = this.retryPolicy.evaluateFailure({
                    previousRetryCount: current.retryCount,
                    maxRetries: current.maxRetries,
                    error: new OutboxDeliveryError(
                      `Unsupported notification outbox channel '${current.channel}'`,
                      { transient: false, code: 'UNSUPPORTED_OUTBOX_CHANNEL' },
                    ),
                    forcePermanent: true,
                  });
                  span.setStatus({ code: SpanStatusCode.ERROR, message: 'unsupported_outbox_channel' });
                  const markedFailed = await this.tryMarkFailed(
                    { ...current, traceparent: effectiveTraceparent },
                    activeClaimToken,
                    evaluation,
                  );
                  if (markedFailed) {
                    failed++;
                  }
                  return;
                }

                if (!current.destination || !this.emailSender) {
                  const evaluation = this.retryPolicy.evaluateFailure({
                    previousRetryCount: current.retryCount,
                    maxRetries: current.maxRetries,
                    error: new OutboxDeliveryError(
                      current.destination
                        ? 'Email sender not configured for EMAIL outbox channel'
                        : 'Missing destination address for EMAIL outbox channel',
                      { transient: false, code: current.destination ? 'EMAIL_SENDER_MISSING' : 'DESTINATION_MISSING' },
                    ),
                    forcePermanent: true,
                  });
                  span.setStatus({ code: SpanStatusCode.ERROR, message: 'missing_email_sender_or_destination' });
                  const markedFailed = await this.tryMarkFailed(
                    { ...current, traceparent: effectiveTraceparent },
                    activeClaimToken,
                    evaluation,
                  );
                  if (markedFailed) {
                    failed++;
                  }
                  return;
                }

                const linkedSignal = createAbortControllerForSend(this.sendTimeoutMs, cycleOptions.signal);
                try {
                  await this.emailSender.send(current.destination, current.subject, current.content, {
                    outboxId: current.id,
                    eventType: current.eventType ?? 'GENERIC_NOTIFICATION',
                    idempotencyKey: current.idempotencyKey ?? `outbox:${current.id}`,
                    traceparent: effectiveTraceparent,
                    createdAt: current.createdAt,
                    signal: linkedSignal.signal,
                  });
                } catch (err: unknown) {
                  const evaluation = this.retryPolicy.evaluateFailure({
                    previousRetryCount: current.retryCount,
                    maxRetries: current.maxRetries,
                    error: err,
                    fallbackMessage: 'Unknown email delivery failure',
                  });
                  span.setStatus({ code: SpanStatusCode.ERROR, message: evaluation.errorCode ?? 'delivery_failed' });
                  const markedFailed = await this.tryMarkFailed(
                    { ...current, traceparent: effectiveTraceparent },
                    activeClaimToken,
                    evaluation,
                    Date.now() - startedAtMs,
                  );
                  if (markedFailed) {
                    failed++;
                  }
                  return;
                } finally {
                  linkedSignal.cleanup();
                }

                const markedProcessed = await this.tryMarkProcessed(
                  { ...current, traceparent: effectiveTraceparent },
                  activeClaimToken,
                  queueAgeMs,
                  Date.now() - startedAtMs,
                );
                if (markedProcessed) {
                  span.setStatus({ code: SpanStatusCode.OK });
                  processed++;
                }
              } finally {
                activeClaims.delete(current.id);
              }
            });
          } finally {
            span.end();
          }
        },
      );
    };

    try {
      const runners = Array.from({ length: workerCount }, async () => {
        while (true) {
          if (shouldStopDispatch()) {
            return;
          }
          const index = cursor++;
          if (index >= messages.length) {
            return;
          }
          await processSingleItem(messages[index]!);
        }
      });

      await Promise.all(runners);
    } finally {
      stopHeartbeat();
      if (cycleOptions.heartbeatStopSignal) {
        cycleOptions.heartbeatStopSignal.removeEventListener('abort', onExternalStop);
      }
      if (activeHeartbeatPromise) {
        await Promise.allSettled([activeHeartbeatPromise]);
      }
    }

    return {
      claimed: messages.length,
      processed,
      failed,
      abortedByHeartbeat: heartbeatFailed,
    };
  }

  private async tryMarkProcessed(
    msg: OutboxMessage,
    claimToken: string | undefined,
    queueAgeMs: number | null,
    durationMs: number,
  ): Promise<boolean> {
    try {
      const updated = await this.notificationRepository.markOutboxProcessed(msg.id, claimToken, this.workerId);
      if (updated) {
        this.logger?.info(
          {
            outboxId: msg.id,
            eventType: msg.eventType ?? 'GENERIC_NOTIFICATION',
            channel: msg.channel,
            workerId: this.workerId,
            attempt: msg.retryCount + 1,
            maxRetries: msg.maxRetries,
            queueAgeMs,
            durationMs,
            traceparent: msg.traceparent ?? null,
            outcome: 'sent',
          },
          'Outbox notification processed successfully',
        );
      } else {
        this.logger?.warn(
          {
            outboxId: msg.id,
            eventType: msg.eventType ?? 'GENERIC_NOTIFICATION',
            channel: msg.channel,
            workerId: this.workerId,
            attempt: msg.retryCount + 1,
            traceparent: msg.traceparent ?? null,
            outcome: 'fencing_rejected',
          },
          'Outbox confirmation skipped due to fencing or recipient anonymization',
        );
      }
      return updated;
    } catch (err: unknown) {
      this.logger?.error(
        {
          outboxId: msg.id,
          eventType: msg.eventType ?? 'GENERIC_NOTIFICATION',
          workerId: this.workerId,
          error: sanitizeOutboxErrorMessage(err instanceof Error ? err.message : 'Failed to persist processed state'),
          outcome: 'persistence_error_after_send',
        },
        'Could not persist ENVIADO after delivery; sweeper will recover on lease expiry',
      );
      return false;
    }
  }

  private async tryMarkFailed(
    msg: OutboxMessage,
    claimToken: string | undefined,
    evaluation: ReturnType<OutboxRetryPolicy['evaluateFailure']>,
    durationMs?: number,
  ): Promise<boolean> {
    try {
      const updated = await this.notificationRepository.markOutboxFailed(msg.id, evaluation.sanitizedError, {
        claimToken,
        workerId: this.workerId,
        delayMs: evaluation.delayMs,
        forcePermanent: evaluation.isPermanent,
      });

      if (updated) {
        const logPayload = {
          outboxId: msg.id,
          eventType: msg.eventType ?? 'GENERIC_NOTIFICATION',
          channel: msg.channel,
          workerId: this.workerId,
          attempt: evaluation.newRetryCount,
          maxRetries: msg.maxRetries,
          status: evaluation.status,
          delayMs: evaluation.delayMs,
          statusCode: evaluation.statusCode,
          errorCode: evaluation.errorCode,
          error: evaluation.sanitizedError,
          durationMs: durationMs ?? null,
          traceparent: msg.traceparent ?? null,
          outcome: evaluation.status === 'FALLIDO' ? 'failed_permanent' : 'retry_scheduled',
        };
        if (evaluation.status === 'FALLIDO') {
          this.logger?.error(logPayload, 'Outbox message reached terminal FALLIDO state');
        } else {
          this.logger?.warn(logPayload, 'Outbox delivery failed transiently; retry scheduled');
        }
      } else {
        this.logger?.warn(
          {
            outboxId: msg.id,
            eventType: msg.eventType ?? 'GENERIC_NOTIFICATION',
            workerId: this.workerId,
            traceparent: msg.traceparent ?? null,
            outcome: 'fencing_rejected',
          },
          'Outbox failure update rejected by fencing or recipient anonymization',
        );
      }

      return updated;
    } catch (err: unknown) {
      this.logger?.error(
        {
          outboxId: msg.id,
          eventType: msg.eventType ?? 'GENERIC_NOTIFICATION',
          workerId: this.workerId,
          error: sanitizeOutboxErrorMessage(err instanceof Error ? err.message : 'Failed to persist failure state'),
          outcome: 'persistence_error_on_failure',
        },
        'Could not persist outbox failure state; sweeper will recover on lease expiry',
      );
      return false;
    }
  }
}

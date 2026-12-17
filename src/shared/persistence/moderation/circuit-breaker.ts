import type { CircuitBreakerState } from '../../application/text-moderation';

export interface CircuitBreakerOptions {
  /** Number of consecutive upstream failures before opening the circuit. */
  readonly failureThreshold?: number;
  /** Cooldown window (ms) in OPEN state before permitting a single HALF_OPEN probe. */
  readonly resetTimeoutMs?: number;
  /** Consecutive HALF_OPEN probe successes required to close the circuit. */
  readonly halfOpenSuccessThreshold?: number;
  /** Clock provider returning epoch milliseconds (injectable for deterministic tests). */
  readonly clock?: () => number;
  /** Optional observer invoked whenever state transitions occur. */
  readonly onStateChange?: (transition: {
    readonly from: CircuitBreakerState;
    readonly to: CircuitBreakerState;
    readonly consecutiveFailures: number;
  }) => void;
}

export interface CircuitBreakerSnapshot {
  readonly state: CircuitBreakerState;
  readonly consecutiveFailures: number;
  readonly halfOpenSuccesses: number;
  readonly openedAtMs: number | null;
}

export class CircuitOpenError extends Error {
  constructor(message = 'Text moderation circuit breaker is OPEN.') {
    super(message);
    this.name = 'CircuitOpenError';
  }
}

/**
 * Deterministic Circuit Breaker (`CLOSED` -> `OPEN` -> `HALF_OPEN`) with a single-flight
 * probe gate in `HALF_OPEN` to prevent stampeding a recovering external dependency.
 */
export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly halfOpenSuccessThreshold: number;
  private readonly clock: () => number;
  private readonly onStateChange?: CircuitBreakerOptions['onStateChange'];

  private state: CircuitBreakerState = 'CLOSED';
  private consecutiveFailures = 0;
  private halfOpenSuccesses = 0;
  private openedAtMs: number | null = null;
  private halfOpenProbeInFlight = false;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.resetTimeoutMs = Math.max(100, options.resetTimeoutMs ?? 30_000);
    this.halfOpenSuccessThreshold = Math.max(1, options.halfOpenSuccessThreshold ?? 2);
    this.clock = options.clock ?? (() => Date.now());
    this.onStateChange = options.onStateChange;
  }

  getSnapshot(): CircuitBreakerSnapshot {
    return {
      state: this.currentEffectiveState(),
      consecutiveFailures: this.consecutiveFailures,
      halfOpenSuccesses: this.halfOpenSuccesses,
      openedAtMs: this.openedAtMs,
    };
  }

  private currentEffectiveState(): CircuitBreakerState {
    if (
      this.state === 'OPEN' &&
      this.openedAtMs !== null &&
      this.clock() - this.openedAtMs >= this.resetTimeoutMs
    ) {
      return 'HALF_OPEN';
    }
    return this.state;
  }

  private transition(to: CircuitBreakerState): void {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    this.onStateChange?.({
      from,
      to,
      consecutiveFailures: this.consecutiveFailures,
    });
  }

  async execute<T>(operation: () => Promise<T>): Promise<{ value: T; state: CircuitBreakerState }> {
    if (this.state === 'OPEN') {
      if (this.openedAtMs !== null && this.clock() - this.openedAtMs >= this.resetTimeoutMs) {
        this.halfOpenSuccesses = 0;
        this.transition('HALF_OPEN');
      } else {
        throw new CircuitOpenError('Circuit breaker is OPEN.');
      }
    }

    if (this.state === 'HALF_OPEN') {
      if (this.halfOpenProbeInFlight) {
        throw new CircuitOpenError('Circuit breaker HALF_OPEN probe already in flight.');
      }
      this.halfOpenProbeInFlight = true;
      try {
        const value = await operation();
        this.halfOpenSuccesses += 1;
        if (this.halfOpenSuccesses >= this.halfOpenSuccessThreshold) {
          this.consecutiveFailures = 0;
          this.halfOpenSuccesses = 0;
          this.openedAtMs = null;
          this.transition('CLOSED');
        }
        return { value, state: this.state };
      } catch (error) {
        this.consecutiveFailures = this.failureThreshold;
        this.halfOpenSuccesses = 0;
        this.openedAtMs = this.clock();
        this.transition('OPEN');
        throw error;
      } finally {
        this.halfOpenProbeInFlight = false;
      }
    }

    try {
      const value = await operation();
      this.consecutiveFailures = 0;
      this.halfOpenSuccesses = 0;
      return { value, state: this.state };
    } catch (error) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.failureThreshold) {
        this.openedAtMs = this.clock();
        this.halfOpenSuccesses = 0;
        this.transition('OPEN');
      }
      throw error;
    }
  }
}

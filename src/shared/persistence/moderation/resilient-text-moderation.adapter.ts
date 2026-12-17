import {
  MAX_TEXT_MODERATION_TIMEOUT_MS,
  sanitizeTextForExternalModeration,
  type TextModerationDecision,
  type TextModerationInput,
  type TextModerationPort,
} from '../../application/text-moderation';
import type { AppLogger } from '../../utils/logger';
import { CircuitBreaker, CircuitOpenError, type CircuitBreakerOptions } from './circuit-breaker';

export interface LexicalFallbackResult {
  readonly allowed: boolean;
  readonly reason?: string;
}

export type LexicalFallbackEvaluator = (text: string) => LexicalFallbackResult;

export interface ResilientTextModerationOptions {
  readonly externalProvider?: TextModerationPort;
  readonly evaluateLexicalFallback: LexicalFallbackEvaluator;
  readonly timeoutMs?: number;
  readonly circuitBreaker?: CircuitBreaker;
  readonly circuitBreakerOptions?: CircuitBreakerOptions;
  readonly logger?: AppLogger;
}

/**
 * Orchestrates PII-safe external text moderation (`<= 2 s` hard timeout + Circuit Breaker)
 * with automatic degraded fallback to the local `es-CO` lexical policy (`D-52`, `MC-RNF-13`).
 */
export class ResilientTextModerationAdapter implements TextModerationPort {
  private readonly externalProvider?: TextModerationPort;
  private readonly evaluateLexicalFallback: LexicalFallbackEvaluator;
  private readonly timeoutMs: number;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly logger?: AppLogger;

  constructor(options: ResilientTextModerationOptions) {
    this.externalProvider = options.externalProvider;
    this.evaluateLexicalFallback = options.evaluateLexicalFallback;
    this.timeoutMs = Math.max(
      100,
      Math.min(options.timeoutMs ?? MAX_TEXT_MODERATION_TIMEOUT_MS, MAX_TEXT_MODERATION_TIMEOUT_MS),
    );
    this.logger = options.logger;
    this.circuitBreaker =
      options.circuitBreaker ??
      new CircuitBreaker({
        ...options.circuitBreakerOptions,
        onStateChange: (transition) => {
          options.circuitBreakerOptions?.onStateChange?.(transition);
          this.logger?.warn(
            {
              fromState: transition.from,
              toState: transition.to,
              consecutiveFailures: transition.consecutiveFailures,
            },
            'Text moderation circuit breaker state changed',
          );
        },
      });
  }

  getCircuitBreakerState() {
    return this.circuitBreaker.getSnapshot();
  }

  private evaluateLocalFallback(
    text: string,
    degraded: boolean,
    circuitState: ReturnType<CircuitBreaker['getSnapshot']>['state'],
  ): TextModerationDecision {
    const lexical = this.evaluateLexicalFallback(text);
    return {
      allowed: lexical.allowed,
      source: degraded ? 'fallback_lexical' : 'lexical',
      degraded,
      circuitState,
      ...(lexical.reason ? { reason: lexical.reason } : {}),
    };
  }

  private async callExternalWithHardTimeout(
    provider: TextModerationPort,
    input: TextModerationInput,
    externalAbort?: AbortSignal,
  ): Promise<TextModerationDecision> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onExternalAbort = () => {
      controller.abort(externalAbort?.reason ?? new Error('Text moderation request aborted'));
    };

    if (externalAbort) {
      if (externalAbort.aborted) {
        onExternalAbort();
      } else {
        externalAbort.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const timeoutErr = new Error(`Text moderation exceeded ${this.timeoutMs}ms timeout`);
        controller.abort(timeoutErr);
        reject(timeoutErr);
      }, this.timeoutMs);
      timer.unref?.();
    });

    try {
      return await Promise.race([provider.moderate(input, controller.signal), timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
      externalAbort?.removeEventListener('abort', onExternalAbort);
    }
  }

  async moderate(input: TextModerationInput, signal?: AbortSignal): Promise<TextModerationDecision> {
    const sanitization = sanitizeTextForExternalModeration(input.text);
    if (!this.externalProvider) {
      return this.evaluateLocalFallback(input.text, false, 'CLOSED');
    }

    if (!sanitization.safeForExternalModeration) {
      const snapshot = this.circuitBreaker.getSnapshot();
      this.logger?.warn(
        {
          reason: 'pii_anonymization_not_guaranteed',
          blockedReason: sanitization.blockedReason ?? 'unverified_pii',
          circuitState: snapshot.state,
          consecutiveFailures: snapshot.consecutiveFailures,
          contentKind: input.contentKind,
          hadPiiRedacted: sanitization.hadPii,
          redactedCategories: sanitization.redactedCategories,
        },
        'External text moderation skipped (fail-closed PII guard); applying es-CO lexical fallback',
      );
      return this.evaluateLocalFallback(input.text, true, snapshot.state);
    }

    const { sanitizedText, hadPii, redactedCategories } = sanitization;

    try {
      const { value: externalDecision, state } = await this.circuitBreaker.execute(() =>
        this.callExternalWithHardTimeout(
          this.externalProvider!,
          { text: sanitizedText, contentKind: input.contentKind },
          signal,
        ),
      );

      if (!externalDecision.allowed) {
        return {
          allowed: false,
          source: 'external',
          degraded: false,
          circuitState: state,
          ...(externalDecision.reason ? { reason: externalDecision.reason } : {}),
        };
      }

      // Defense-in-depth: catch regional es-CO profanity even when a generic upstream provider approves.
      const lexicalDefense = this.evaluateLexicalFallback(input.text);
      if (!lexicalDefense.allowed) {
        return {
          allowed: false,
          source: 'fallback_lexical',
          degraded: false,
          circuitState: state,
          ...(lexicalDefense.reason ? { reason: lexicalDefense.reason } : {}),
        };
      }

      return {
        allowed: true,
        source: 'external',
        degraded: false,
        circuitState: state,
      };
    } catch (error) {
      const snapshot = this.circuitBreaker.getSnapshot();
      const reason = error instanceof CircuitOpenError ? 'circuit_open' : 'upstream_failure';
      this.logger?.warn(
        {
          reason,
          circuitState: snapshot.state,
          consecutiveFailures: snapshot.consecutiveFailures,
          contentKind: input.contentKind,
          hadPiiRedacted: hadPii,
          redactedCategories,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        },
        'External text moderation degraded; applying es-CO lexical fallback',
      );
      return this.evaluateLocalFallback(input.text, true, snapshot.state);
    }
  }
}

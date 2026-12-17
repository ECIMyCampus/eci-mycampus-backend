import {
  ExternalModerationBlockedError,
  MAX_TEXT_MODERATION_TIMEOUT_MS,
  sanitizeTextForExternalModeration,
  type TextModerationDecision,
  type TextModerationInput,
  type TextModerationPort,
} from '../../application/text-moderation';

export interface HttpTextModerationAdapterOptions {
  readonly endpointUrl: string;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
}

function linkAbortSignals(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`External text moderation timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new Error('External text moderation aborted'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

/**
 * HTTP adapter for the external Q&A text moderation service (`D-52`, `MC-QA-RF-01`).
 * Never transmits user IDs, emails, author names, or raw PII, and enforces <= 2000 ms timeout.
 */
export class HttpTextModerationAdapter implements TextModerationPort {
  private readonly endpointUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: HttpTextModerationAdapterOptions) {
    this.endpointUrl = options.endpointUrl;
    this.apiKey = options.apiKey;
    this.timeoutMs = Math.max(100, Math.min(options.timeoutMs ?? MAX_TEXT_MODERATION_TIMEOUT_MS, MAX_TEXT_MODERATION_TIMEOUT_MS));
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async moderate(input: TextModerationInput, signal?: AbortSignal): Promise<TextModerationDecision> {
    const sanitization = sanitizeTextForExternalModeration(input.text);
    if (!sanitization.safeForExternalModeration) {
      throw new ExternalModerationBlockedError(
        sanitization.blockedReason ?? 'pii_anonymization_not_guaranteed',
      );
    }

    const { sanitizedText } = sanitization;
    const { signal: linkedSignal, cleanup } = linkAbortSignals(this.timeoutMs, signal);

    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json',
      };
      if (this.apiKey) {
        headers.authorization = `Bearer ${this.apiKey}`;
      }

      const response = await this.fetchFn(this.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          text: sanitizedText,
          language: 'es-CO',
          contentType: input.contentKind,
        }),
        signal: linkedSignal,
      });

      if (!response.ok) {
        throw new Error(`External moderation HTTP ${response.status}`);
      }

      const payload = (await response.json()) as {
        allowed?: unknown;
        flagged?: unknown;
        reason?: unknown;
      };

      const allowed =
        typeof payload.allowed === 'boolean'
          ? payload.allowed
          : typeof payload.flagged === 'boolean'
            ? !payload.flagged
            : null;

      if (allowed === null) {
        throw new Error('Malformed moderation provider response');
      }

      return {
        allowed,
        source: 'external',
        degraded: false,
        ...(typeof payload.reason === 'string' && payload.reason.trim().length > 0
          ? { reason: payload.reason.trim() }
          : {}),
      };
    } finally {
      cleanup();
    }
  }
}

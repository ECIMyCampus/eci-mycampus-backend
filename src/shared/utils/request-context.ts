import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

export interface CorrelationContext {
  readonly requestId?: string;
  readonly traceparent?: string;
  readonly tracestate?: string;
}

export interface ParsedTraceparent {
  readonly version: '00';
  readonly traceId: string;
  readonly parentId: string;
  readonly traceFlags: string;
}

const TRACEPARENT_PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);

const correlationStorage = new AsyncLocalStorage<CorrelationContext>();

/** Parses and validates a W3C Trace Context v1 `traceparent` header. */
export function parseTraceparent(value: string | null | undefined): ParsedTraceparent | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  const match = TRACEPARENT_PATTERN.exec(normalized);
  if (!match) {
    return null;
  }
  const [, traceId, parentId, traceFlags] = match;
  if (!traceId || !parentId || !traceFlags || traceId === ZERO_TRACE_ID || parentId === ZERO_SPAN_ID) {
    return null;
  }
  return {
    version: '00',
    traceId,
    parentId,
    traceFlags,
  };
}

export function isValidTraceparent(value: string | null | undefined): boolean {
  return parseTraceparent(value) !== null;
}

export function extractTraceId(traceparent: string | null | undefined): string | null {
  return parseTraceparent(traceparent)?.traceId ?? null;
}

function randomNonZeroHex(byteLength: number): string {
  const zero = '0'.repeat(byteLength * 2);
  let candidate = randomBytes(byteLength).toString('hex');
  while (candidate === zero) {
    candidate = randomBytes(byteLength).toString('hex');
  }
  return candidate;
}

/** Formats a valid W3C `traceparent` string from raw OpenTelemetry span context fields. */
export function formatTraceparent(traceId: string, spanId: string, traceFlags: number | string = '01'): string {
  const normalizedTraceId = traceId.trim().toLowerCase();
  const normalizedSpanId = spanId.trim().toLowerCase();
  const normalizedFlags =
    typeof traceFlags === 'number'
      ? (traceFlags & 0xff).toString(16).padStart(2, '0')
      : traceFlags.trim().toLowerCase().padStart(2, '0');
  const candidate = `00-${normalizedTraceId}-${normalizedSpanId}-${normalizedFlags}`;
  return isValidTraceparent(candidate) ? candidate : generateTraceparent();
}

/** Generates a fresh valid W3C Trace Context v1 `traceparent` header. */
export function generateTraceparent(traceFlags = '01'): string {
  const normalizedFlags = /^[0-9a-f]{2}$/i.test(traceFlags) ? traceFlags.toLowerCase() : '01';
  return `00-${randomNonZeroHex(16)}-${randomNonZeroHex(8)}-${normalizedFlags}`;
}

/**
 * Resolves the effective W3C `traceparent` for an incoming request.
 * Prefers an active OpenTelemetry span context when valid, then a valid caller header,
 * and otherwise generates a fresh random W3C `traceparent`.
 */
export function resolveTraceparent(
  rawHeader: string | string[] | undefined,
  activeSpanTraceparent?: string | null,
): string {
  if (isValidTraceparent(activeSpanTraceparent)) {
    return activeSpanTraceparent!.trim().toLowerCase();
  }
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const parsed = parseTraceparent(candidate);
  if (parsed) {
    return `${parsed.version}-${parsed.traceId}-${parsed.parentId}-${parsed.traceFlags}`;
  }
  return generateTraceparent();
}

export function getCorrelationContext(): CorrelationContext | undefined {
  return correlationStorage.getStore();
}

export function getCurrentRequestId(): string | null {
  const requestId = correlationStorage.getStore()?.requestId;
  return typeof requestId === 'string' && requestId.trim().length > 0 ? requestId.trim() : null;
}

export function getCurrentTraceparent(): string | null {
  const traceparent = correlationStorage.getStore()?.traceparent;
  return isValidTraceparent(traceparent) ? traceparent!.trim().toLowerCase() : null;
}

/** Runs `fn` within an isolated AsyncLocalStorage correlation scope. */
export function runWithCorrelationContext<T>(context: CorrelationContext, fn: () => T): T {
  const existing = correlationStorage.getStore();
  const merged: CorrelationContext = {
    requestId: context.requestId ?? existing?.requestId,
    traceparent: context.traceparent ?? existing?.traceparent,
    tracestate: context.tracestate ?? existing?.tracestate,
  };
  return correlationStorage.run(merged, fn);
}

/**
 * Binds correlation metadata to the current async execution context (used in Fastify `onRequest`).
 */
export function enterCorrelationContext(context: CorrelationContext): void {
  const existing = correlationStorage.getStore();
  correlationStorage.enterWith({
    requestId: context.requestId ?? existing?.requestId,
    traceparent: context.traceparent ?? existing?.traceparent,
    tracestate: context.tracestate ?? existing?.tracestate,
  });
}

import { extractTraceId, getCorrelationContext } from './request-context';

/** Minimal logging port to avoid coupling internal layers to Pino/Fastify. */
export interface AppLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export const REDACTED_VALUE = '[REDACTED]';
const MAX_SANITIZE_DEPTH = 10;

const SENSITIVE_FIELD_NAMES = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-origin-verify',
  'x-azure-fdid',
  'password',
  'passwordHash',
  'newPassword',
  'currentPassword',
  'confirmPassword',
  'email',
  'userEmail',
  'recipientEmail',
  'destination',
  'token',
  'accessToken',
  'refreshToken',
  'idToken',
  'resetToken',
  'verificationToken',
  'qrToken',
  'apiKey',
  'api_key',
  'clientSecret',
  'client_secret',
  'secret',
  'jwtSecret',
  'originVerifySecret',
  'connectionString',
  'connection_string',
  'sasToken',
  'credential',
  'credentials',
] as const;

/**
 * Native `pino.redact` path expressions covering top-level, HTTP headers, error wrappers,
 * and common nested object levels. Paired with `sanitizeLogValue` for arbitrary-depth
 * case-insensitive and prefix/pattern matching (`password*`, tokens, emails, etc.).
 */
export const PINO_REDACT_PATHS: string[] = [
  ...SENSITIVE_FIELD_NAMES.map((field) => (field.includes('-') ? `["${field}"]` : field)),
  ...SENSITIVE_FIELD_NAMES.map((field) => (field.includes('-') ? `*["${field}"]` : `*.${field}`)),
  ...SENSITIVE_FIELD_NAMES.map((field) => (field.includes('-') ? `*.*["${field}"]` : `*.*.${field}`)),
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["set-cookie"]',
  'req.headers["x-origin-verify"]',
  'req.headers["x-azure-fdid"]',
  'headers.authorization',
  'headers.cookie',
  'headers["set-cookie"]',
  'headers["x-origin-verify"]',
  'headers["x-azure-fdid"]',
  'res.headers["set-cookie"]',
  'err.config.headers.authorization',
  'err.config.headers.cookie',
  'err.config.headers["x-origin-verify"]',
  'err.config.headers["x-azure-fdid"]',
  'err.request.headers.authorization',
  'err.request.headers.cookie',
  'err.response.headers["set-cookie"]',
];

const SENSITIVE_KEY_EXACT = new Set(
  SENSITIVE_FIELD_NAMES.map((name) => name.toLowerCase().replace(/[-_]/g, '')),
);

const SENSITIVE_KEY_PATTERNS: RegExp[] = [
  /^password/i,
  /password$/i,
  /passwd/i,
  /authorization$/i,
  /^(set)?cookie$/i,
  /x[-_]?origin[-_]?verify/i,
  /x[-_]?azure[-_]?fdid/i,
  /email$/i,
  /token$/i,
  /secret$/i,
  /api[-_]?key$/i,
  /connection[-_]?string$/i,
  /shared[-_]?access[-_]?signature/i,
  /instrumentation[-_]?key/i,
  /account[-_]?key/i,
  /credential/i,
];

/** Returns true when a log object key must always be redacted. */
export function isSensitiveLogKey(key: string): boolean {
  const normalized = key.trim().toLowerCase().replace(/[-_]/g, '');
  if (!normalized) {
    return false;
  }
  if (SENSITIVE_KEY_EXACT.has(normalized)) {
    return true;
  }
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key.trim()));
}

/** Scrubs common PII and credential patterns embedded inside free-form log strings or URLs. */
export function scrubSensitiveText(value: string): string {
  return value
    .replace(/(postgresql?:\/\/)[^:\s/@]+:[^@\s/]+@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(
      /\b(AccountKey|SharedAccessSignature|InstrumentationKey|Password|pwd|api_key|apiKey|token|access_token|refresh_token|client_secret|secret|sig)=([^&\s;"']+)/gi,
      '$1=[REDACTED]',
    );
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively redacts sensitive keys, PII strings, and nested Error structures
 * with cycle protection and bounded traversal depth.
 */
export function sanitizeLogValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return scrubSensitiveText(value);
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return '[MAX_DEPTH]';
  }
  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof RegExp) {
    return value.toString();
  }
  if (Buffer.isBuffer(value)) {
    return `[Buffer ${value.length} bytes]`;
  }

  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, seen, depth + 1));
  }

  if (value instanceof Error) {
    return sanitizeErrorObject(value, seen, depth);
  }

  const out: Record<string, unknown> = {};
  const record = isPlainObject(value) ? value : (value as Record<string, unknown>);
  for (const key of Object.keys(record)) {
    if (isSensitiveLogKey(key)) {
      out[key] = REDACTED_VALUE;
    } else {
      out[key] = sanitizeLogValue(record[key], seen, depth + 1);
    }
  }
  return out;
}

function sanitizeErrorObject(
  err: Error,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): Record<string, unknown> {
  const errWithExtras = err as Error & Record<string, unknown>;
  const out: Record<string, unknown> = {
    type: err.constructor?.name || err.name || 'Error',
    name: err.name,
    message: scrubSensitiveText(err.message),
  };

  if (typeof err.stack === 'string') {
    out.stack = scrubSensitiveText(err.stack);
  }
  if ('code' in errWithExtras && errWithExtras.code !== undefined) {
    out.code = errWithExtras.code;
  }
  if ('statusCode' in errWithExtras && errWithExtras.statusCode !== undefined) {
    out.statusCode = errWithExtras.statusCode;
  }
  if ('cause' in errWithExtras && errWithExtras.cause !== undefined) {
    out.cause = sanitizeLogValue(errWithExtras.cause, seen, depth + 1);
  }

  for (const key of Object.keys(errWithExtras)) {
    if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause' || key === 'code' || key === 'statusCode') {
      continue;
    }
    if (isSensitiveLogKey(key)) {
      out[key] = REDACTED_VALUE;
    } else {
      out[key] = sanitizeLogValue(errWithExtras[key], seen, depth + 1);
    }
  }

  return out;
}

export function sanitizeHeaders(headers: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!headers) {
    return undefined;
  }
  const sanitized: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(headers)) {
    sanitized[key] = isSensitiveLogKey(key) ? REDACTED_VALUE : sanitizeLogValue(val);
  }
  return sanitized;
}

export interface SafePinoLoggerOptions {
  level: string;
  stream?: NodeJS.WritableStream;
  redact: {
    paths: string[];
    censor: string;
  };
  mixin: () => Record<string, unknown>;
  formatters: {
    log: (obj: Record<string, unknown>) => Record<string, unknown>;
  };
  serializers: {
    req: (req: {
      id?: string | number;
      method?: string;
      url?: string;
      ip?: string;
      remoteAddress?: string;
      headers?: Record<string, unknown>;
    }) => {
      [key: string]: unknown;
      method?: string;
      url?: string;
      version?: string;
      host?: string;
      remoteAddress?: string;
      remotePort?: number;
    };
    res: (res: {
      statusCode?: number;
      getHeaders?: () => Record<string, unknown>;
      headers?: unknown;
    }) => {
      [key: string]: unknown;
      statusCode?: number;
    };
    err: (err: unknown) => {
      [key: string]: unknown;
      type: string;
      message: string;
      stack: string;
    };
  };
}

/**
 * Builds hardened Fastify/Pino logger options combining native `pino.redact`,
 * deep recursive sanitization, safe HTTP/error serializers, and automatic
 * `requestId` / `traceparent` / `traceId` correlation mixin.
 */
export function buildPinoLoggerOptions(options: {
  level?: string;
  stream?: NodeJS.WritableStream;
} = {}): SafePinoLoggerOptions {
  return {
    level: options.level ?? 'info',
    ...(options.stream ? { stream: options.stream } : {}),
    redact: {
      paths: PINO_REDACT_PATHS,
      censor: REDACTED_VALUE,
    },
    mixin() {
      const ctx = getCorrelationContext();
      if (!ctx) {
        return {};
      }
      const fields: Record<string, unknown> = {};
      if (ctx.requestId) {
        fields.requestId = ctx.requestId;
      }
      if (ctx.traceparent) {
        fields.traceparent = ctx.traceparent;
        const traceId = extractTraceId(ctx.traceparent);
        if (traceId) {
          fields.traceId = traceId;
        }
      }
      return fields;
    },
    formatters: {
      log(obj) {
        const sanitized: Record<string, unknown> = {};
        for (const key of Object.keys(obj)) {
          // Leave Fastify/Pino standard keys for their dedicated sanitizing serializers
          // so prototype getters (`request.headers`, `reply.getHeaders()`) are preserved and redacted.
          if (key === 'req' || key === 'res' || key === 'err') {
            sanitized[key] = obj[key];
          } else if (isSensitiveLogKey(key)) {
            sanitized[key] = REDACTED_VALUE;
          } else {
            sanitized[key] = sanitizeLogValue(obj[key]);
          }
        }
        return sanitized;
      },
    },
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: typeof req.url === 'string' ? scrubSensitiveText(req.url) : req.url,
          remoteAddress: req.ip ?? req.remoteAddress,
          headers: sanitizeHeaders(req.headers),
        };
      },
      res(res) {
        const rawHeaders =
          typeof res.getHeaders === 'function'
            ? res.getHeaders()
            : typeof res.headers === 'object' && res.headers !== null
              ? (res.headers as Record<string, unknown>)
              : undefined;
        return {
          statusCode: res.statusCode,
          headers: sanitizeHeaders(rawHeaders),
        };
      },
      err(err) {
        const sanitized = sanitizeLogValue(err);
        if (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
          const obj = sanitized as Record<string, unknown>;
          return {
            ...obj,
            type: typeof obj.type === 'string' ? obj.type : 'Error',
            message: typeof obj.message === 'string' ? obj.message : '',
            stack: typeof obj.stack === 'string' ? obj.stack : '',
          };
        }
        return {
          type: 'Error',
          message: typeof sanitized === 'string' ? sanitized : 'Unknown error',
          stack: '',
        };
      },
    },
  };
}

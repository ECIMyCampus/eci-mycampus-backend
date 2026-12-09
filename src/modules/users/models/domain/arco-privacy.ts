const EMAIL_PATTERN_SOURCE = '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}';
const MOBILE_OR_CO_PHONE_RE = /(?:\btel:\s*)?(?:\+?57[\s.-]*)?3\d{2}[\s.-]?\d{3}[\s.-]?\d{4}\b|\+?57[\s.-]+\d{7,10}\b/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /^(token|email|code|secret|password|authorization|key|user|userId|reporterId|answeredBy|reviewedBy)$/i;
const SENSITIVE_URL_QUERY_VALUE_RE =
  /([?&](?:token|email|code|secret|password|authorization|key|user|userId|reporterId|answeredBy|reviewedBy)=)([^&#\s)]+)/gi;
const OUTBOX_PII_JSON_KEYS = new Set(['email', 'recipientemail', 'to', 'recipient', 'fullname', 'username']);

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redacts third-party emails, mobile phone numbers, and credential/identity URL parameters
 * in export fields authored or triggered by other actors (`MC-USR-RF-02`, `MC-RN-031`).
 */
export function sanitizeThirdPartyPii(text: string, ownerEmail: string): string {
  const normalizedOwner = ownerEmail.trim().toLowerCase();
  const withoutThirdPartyEmails = text.replace(new RegExp(EMAIL_PATTERN_SOURCE, 'g'), (matched) =>
    normalizedOwner && matched.toLowerCase() === normalizedOwner ? matched : '[correo redactado]',
  );
  const withoutPhones = withoutThirdPartyEmails.replace(MOBILE_OR_CO_PHONE_RE, '[teléfono redactado]');
  return withoutPhones.replace(SENSITIVE_URL_QUERY_VALUE_RE, '$1[redactado]');
}

/** Strips external origins, fragments, sensitive params, and third-party PII from notification link URLs. */
export function sanitizeExportLinkUrl(linkUrl: string | null, ownerEmail: string): string | null {
  if (!linkUrl) return null;
  const trimmed = linkUrl.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return null;
  }
  const parsed = new URL(trimmed, 'http://localhost');
  for (const key of [...parsed.searchParams.keys()]) {
    if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
      parsed.searchParams.delete(key);
    }
  }
  const sanitizedSearch = parsed.searchParams.toString();
  const rebuilt = `${parsed.pathname}${sanitizedSearch ? `?${sanitizedSearch}` : ''}`;
  return sanitizeThirdPartyPii(rebuilt, ownerEmail);
}

/** Prevents accidental email or phone strings in admin ticketReference metadata from leaking into `audit_logs`. */
export function sanitizeAuditTicketReference(ticketReference?: string): string | undefined {
  if (!ticketReference) return undefined;
  return sanitizeThirdPartyPii(ticketReference, '');
}

export interface SuppressedIdentityMatchers {
  email: string;
  fullName?: string | null;
  verificationToken?: string | null;
}

function scrubStringWithMatchers(value: string, matchers: SuppressedIdentityMatchers): string {
  let result = value;
  const trimmedEmail = matchers.email.trim();
  if (trimmedEmail.length > 0) {
    result = result.replace(new RegExp(escapeRegExp(trimmedEmail), 'gi'), '[correo suprimido]');
  }
  const trimmedToken = matchers.verificationToken?.trim();
  if (trimmedToken && trimmedToken.length > 0) {
    result = result.replace(new RegExp(escapeRegExp(trimmedToken), 'g'), '[token suprimido]');
  }
  const trimmedName = matchers.fullName?.trim();
  if (trimmedName && trimmedName.length >= 5 && trimmedName !== 'Usuario Anonimizado') {
    result = result.replace(new RegExp(escapeRegExp(trimmedName), 'gi'), 'Usuario Anonimizado');
  }
  return result;
}

function scrubJsonValue(value: unknown, matchers: SuppressedIdentityMatchers): unknown {
  if (typeof value === 'string') {
    return scrubStringWithMatchers(value, matchers);
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubJsonValue(item, matchers));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === 'string' && OUTBOX_PII_JSON_KEYS.has(key.toLowerCase())) {
        const scrubbed = scrubStringWithMatchers(entry, matchers);
        out[key] =
          scrubbed === entry && entry.includes('@') && key.toLowerCase() !== 'fullname'
            ? '[correo suprimido]'
            : scrubbed;
      } else {
        out[key] = scrubJsonValue(entry, matchers);
      }
    }
    return out;
  }
  return value;
}

export interface OutboxScrubInput {
  status: 'PENDIENTE' | 'EN_PROCESO' | 'ENVIADO' | 'FALLIDO';
  destination: string | null;
  subject: string;
  content: string;
  payload: unknown;
  lastError: string | null;
}

export interface OutboxScrubResult {
  status: 'PENDIENTE' | 'EN_PROCESO' | 'ENVIADO' | 'FALLIDO';
  destination: null;
  subject: string;
  content: string;
  payload: unknown;
  lastError: string | null;
}

/**
 * Scrubs recipient PII and tokens across all `notification_outbox` columns while preserving
 * non-PII operational delivery and DLQ metadata (`MC-RN-034`, `MC-RNF-02`).
 */
export function scrubOutboxRecordForAnonymization(
  record: OutboxScrubInput,
  matchers: SuppressedIdentityMatchers,
): OutboxScrubResult {
  const isPendingOrInFlight = record.status === 'PENDIENTE' || record.status === 'EN_PROCESO';
  return {
    status: isPendingOrInFlight ? 'FALLIDO' : record.status,
    destination: null,
    subject: scrubStringWithMatchers(record.subject, matchers),
    content: scrubStringWithMatchers(record.content, matchers),
    payload: record.payload === null || record.payload === undefined ? record.payload : scrubJsonValue(record.payload, matchers),
    lastError: isPendingOrInFlight
      ? 'Canceled due to user anonymization'
      : record.lastError !== null
        ? scrubStringWithMatchers(record.lastError, matchers)
        : null,
  };
}

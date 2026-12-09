const EMAIL_PATTERN_SOURCE = '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}';
const MOBILE_OR_CO_PHONE_RE =
  /(?:\btel:\s*)?(?:(?:\(\+?57\)|\+?57)[\s.-]*(?:\((?:3\d{2}|60[1-8])\)|(?:3\d{2}|60[1-8]))[\s.-]*\d{3}[\s.-]*\d{4}|(?:\(\+?57\)|\+?57)[\s.-]*\d{7,10}|\((?:3\d{2}|60[1-8])\)[\s.-]*\d{3}[\s.-]*\d{4}|(?:3\d{2}|60[1-8])[\s.-]?\d{3}[\s.-]?\d{4}|\+\d{1,3}[\s.-]+\(?\d{1,4}\)?[\s.-]+\d{3,4}[\s.-]+\d{3,4})\b/gi;
const LABELED_DOCUMENT_ID_RE =
  /\b(?:C\.?\s*C\.?|T\.?\s*I\.?|C\.?\s*E\.?|c[eé]dula(?:\s+de\s+ciudadan[ií]a)?|documento(?:\s+de\s+identidad)?|pasaporte|nit)(?=\s|\.|#|:|=|\d)\s*(?:no\.?|nro\.?|n[úu]mero|#|:|=)?\s*(?:\d[\d.-]{5,14}\d)\b/gi;
const LABELED_ACTOR_UUID_RE =
  /(\b(?:user(?:Id)?|actor(?:Id)?|organizer(?:Id)?|moderator(?:Id)?|reviewer(?:Id)?|reporter(?:Id)?|answeredBy|reviewedBy|recipient(?:Id)?|usuario|organizador|moderador|revisor|reportante|autor)\b(?:\s*(?:id)?\s*(?::|=|#|es)\s*|\s+))([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /^(token|email|code|secret|password|authorization|key|user|userId|actorId|organizerId|moderatorId|reviewerId|reporterId|targetUserId|recipientId|answeredBy|reviewedBy|access_token|refresh_token|id_token|sig|signature|phone|document|oid|microsoftOid)$/i;
const SENSITIVE_URL_QUERY_VALUE_RE =
  /([?&](?:token|email|code|secret|password|authorization|key|user|userId|actorId|organizerId|moderatorId|reviewerId|reporterId|targetUserId|recipientId|answeredBy|reviewedBy|access_token|refresh_token|id_token|sig|signature|phone|document|oid|microsoftOid)=)([^&#\s)]+)/gi;
const USERS_PATH_UUID_RE =
  /(\/(?:admin\/)?users\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\b)/gi;

const OUTBOX_EMAIL_JSON_KEYS = new Set([
  'email',
  'recipientemail',
  'senderemail',
  'backupemail',
  'mail',
  'to',
  'cc',
  'bcc',
  'replyto',
  'reply-to',
  'destination',
  'recipient',
  'address',
]);
const OUTBOX_NAME_JSON_KEYS = new Set([
  'fullname',
  'username',
  'name',
  'recipientname',
  'authorname',
  'organizername',
  'firstname',
  'lastname',
  'displayname',
]);
const OUTBOX_PHONE_JSON_KEYS = new Set(['phone', 'phonenumber', 'mobile', 'cellphone', 'telephone']);
const OUTBOX_SECRET_ID_JSON_KEYS = new Set([
  'token',
  'verificationtoken',
  'resettoken',
  'passwordresettoken',
  'emailverificationtoken',
  'oid',
  'microsoftoid',
  'document',
  'nationalid',
]);

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactTextPii(
  text: string,
  ownerEmail: string,
  ownerId: string | undefined,
  emailMarker: string,
  phoneMarker: string,
  queryMarker: string,
): string {
  const normalizedOwner = ownerEmail.trim().toLowerCase();
  const normalizedOwnerId = ownerId?.trim().toLowerCase() ?? '';

  const withoutThirdPartyEmails = text.replace(new RegExp(EMAIL_PATTERN_SOURCE, 'g'), (matched) =>
    normalizedOwner && matched.toLowerCase() === normalizedOwner ? matched : emailMarker,
  );
  const withoutPhones = withoutThirdPartyEmails.replace(MOBILE_OR_CO_PHONE_RE, phoneMarker);
  const withoutDocuments = withoutPhones.replace(LABELED_DOCUMENT_ID_RE, '[documento redactado]');
  const withoutActorUuids = withoutDocuments.replace(
    LABELED_ACTOR_UUID_RE,
    (full, prefix: string, uuid: string) =>
      normalizedOwnerId && uuid.toLowerCase() === normalizedOwnerId ? full : `${prefix}[id redactado]`,
  );
  return withoutActorUuids.replace(SENSITIVE_URL_QUERY_VALUE_RE, `$1${queryMarker}`);
}

/**
 * Redacts third-party emails, phone numbers, labeled identity/document numbers, third-party
 * actor UUIDs, and credential/identity URL parameters in export fields (`MC-USR-RF-02`, `MC-RN-031`).
 */
export function sanitizeThirdPartyPii(text: string, ownerEmail: string, ownerId?: string): string {
  return redactTextPii(text, ownerEmail, ownerId, '[correo redactado]', '[teléfono redactado]', '[redactado]');
}

/** Strips external origins, fragments, third-party user path IDs, sensitive params, and third-party PII from notification link URLs. */
export function sanitizeExportLinkUrl(linkUrl: string | null, ownerEmail: string, ownerId?: string): string | null {
  if (!linkUrl) return null;
  const trimmed = linkUrl.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return null;
  }
  const normalizedOwnerId = ownerId?.trim().toLowerCase() ?? '';
  const parsed = new URL(trimmed, 'http://localhost');
  const sanitizedPathname = parsed.pathname.replace(
    USERS_PATH_UUID_RE,
    (full, prefix: string, uuid: string, suffix: string) =>
      normalizedOwnerId && uuid.toLowerCase() === normalizedOwnerId ? full : `${prefix}[id redactado]${suffix}`,
  );
  for (const key of [...parsed.searchParams.keys()]) {
    const value = parsed.searchParams.get(key) ?? '';
    if (
      SENSITIVE_QUERY_PARAM_RE.test(key) ||
      new RegExp(EMAIL_PATTERN_SOURCE).test(value) ||
      new RegExp(MOBILE_OR_CO_PHONE_RE.source, 'i').test(value)
    ) {
      parsed.searchParams.delete(key);
    }
  }
  const sanitizedSearch = parsed.searchParams.toString();
  const rebuilt = `${sanitizedPathname}${sanitizedSearch ? `?${sanitizedSearch}` : ''}`;
  return sanitizeThirdPartyPii(rebuilt, ownerEmail, ownerId);
}

/** Prevents accidental email, phone, or personal ID strings in admin reference metadata from leaking into `audit_logs`. */
export function sanitizeAuditTicketReference(ticketReference?: string): string | undefined {
  if (!ticketReference) return undefined;
  return sanitizeThirdPartyPii(ticketReference, '');
}

export interface SuppressedIdentityMatchers {
  email: string;
  fullName?: string | null;
  verificationToken?: string | null;
  passwordResetToken?: string | null;
  microsoftOid?: string | null;
}

function scrubStringWithMatchers(value: string, matchers: SuppressedIdentityMatchers): string {
  let result = value;
  const trimmedEmail = matchers.email.trim();
  if (trimmedEmail.length > 0) {
    result = result.replace(new RegExp(escapeRegExp(trimmedEmail), 'gi'), '[correo suprimido]');
  }
  for (const secretLiteral of [matchers.verificationToken, matchers.passwordResetToken, matchers.microsoftOid]) {
    const trimmedSecret = secretLiteral?.trim();
    if (trimmedSecret && trimmedSecret.length > 0) {
      result = result.replace(new RegExp(escapeRegExp(trimmedSecret), 'g'), '[token suprimido]');
    }
  }
  const trimmedName = matchers.fullName?.trim();
  if (trimmedName && trimmedName.length >= 2 && trimmedName !== 'Usuario Anonimizado') {
    if (trimmedName.length >= 5) {
      result = result.replace(new RegExp(escapeRegExp(trimmedName), 'gi'), 'Usuario Anonimizado');
    } else {
      result = result.replace(
        new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(trimmedName)}(?![\\p{L}\\p{N}])`, 'giu'),
        'Usuario Anonimizado',
      );
    }
  }
  return redactTextPii(result, '', undefined, '[correo suprimido]', '[teléfono suprimido]', '[suprimido]');
}

function scrubJsonValue(
  value: unknown,
  matchers: SuppressedIdentityMatchers,
  keyHint?: string,
): unknown {
  const normalizedKey = keyHint?.toLowerCase() ?? '';
  if (typeof value === 'string') {
    if (OUTBOX_NAME_JSON_KEYS.has(normalizedKey)) {
      return 'Usuario Anonimizado';
    }
    if (OUTBOX_EMAIL_JSON_KEYS.has(normalizedKey)) {
      return value.includes('@') || normalizedKey === 'email' || normalizedKey === 'destination' || normalizedKey === 'to' || normalizedKey === 'cc' || normalizedKey === 'bcc' || normalizedKey === 'replyto' || normalizedKey === 'reply-to'
        ? '[correo suprimido]'
        : scrubStringWithMatchers(value, matchers);
    }
    if (OUTBOX_PHONE_JSON_KEYS.has(normalizedKey) && value.trim().length > 0) {
      return '[teléfono suprimido]';
    }
    if (OUTBOX_SECRET_ID_JSON_KEYS.has(normalizedKey) && value.trim().length > 0) {
      return '[suprimido]';
    }
    if (normalizedKey === 'linkurl') {
      const cleanedUrl = sanitizeExportLinkUrl(value, '') ?? null;
      return cleanedUrl !== null ? scrubStringWithMatchers(cleanedUrl, matchers) : null;
    }
    return scrubStringWithMatchers(value, matchers);
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubJsonValue(item, matchers, keyHint));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = scrubJsonValue(entry, matchers, key);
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

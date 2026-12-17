export const MAX_TEXT_MODERATION_TIMEOUT_MS = 2_000;

export type TextModerationContentKind = 'qa_question' | 'qa_answer';

export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export type TextModerationSource = 'external' | 'fallback_lexical' | 'lexical';

export interface TextModerationInput {
  /** Plain user text scrubbed before crossing any external boundary. */
  readonly text: string;
  readonly contentKind: TextModerationContentKind;
}

export interface TextModerationDecision {
  readonly allowed: boolean;
  readonly source: TextModerationSource;
  readonly degraded: boolean;
  readonly circuitState?: CircuitBreakerState;
  readonly reason?: string;
}

export interface PiiSanitizationResult {
  readonly sanitizedText: string;
  readonly hadPii: boolean;
  readonly redactedCategories: readonly string[];
}

export interface TextModerationPort {
  moderate(input: TextModerationInput, signal?: AbortSignal): Promise<TextModerationDecision>;
}

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const BEARER_OR_JWT_RE =
  /(?:\bBearer\s+[A-Za-z0-9\-._~+/]+=*|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:token|email|code|secret|password|authorization|key|user|userId|actorId|organizerId|moderatorId|reviewerId|reporterId|targetUserId|recipientId|answeredBy|reviewedBy|access_token|refresh_token|id_token|sig|signature|phone|document|oid|microsoftOid)=)([^&#\s)]+)/gi;
const LABELED_DOCUMENT_ID_RE =
  /\b(?:C\.?\s*C\.?|T\.?\s*I\.?|C\.?\s*E\.?|c[eé]dula(?:\s+de\s+ciudadan[ií]a)?|documento(?:\s+de\s+identidad)?|pasaporte|nit)(?=\s|\.|#|:|=|\d)\s*(?:no\.?|nro\.?|n[úu]mero|#|:|=)?\s*(?:\d[\d.-]{5,14}\d)\b/gi;
const PHONE_RE =
  /(?:\btel:\s*)?(?:(?:\(\+?57\)|\+?57)[\s.-]*(?:\((?:3\d{2}|60[1-8])\)|(?:3\d{2}|60[1-8]))[\s.-]*\d{3}[\s.-]*\d{4}|(?:\(\+?57\)|\+?57)[\s.-]*\d{7,10}|\((?:3\d{2}|60[1-8])\)[\s.-]*\d{3}[\s.-]*\d{4}|(?:3\d{2}|60[1-8])[\s.-]?\d{3}[\s.-]?\d{4}|\+\d{1,3}[\s.-]+\(?\d{1,4}\)?[\s.-]+\d{3,4}[\s.-]+\d{3,4})\b/gi;

/**
 * Removes personal data (emails, phone numbers, identity documents, UUID identifiers,
 * and tokens/credentials) before any text can leave the backend to an external moderation provider.
 */
export function sanitizeTextForExternalModeration(text: string): PiiSanitizationResult {
  const categories = new Set<string>();
  let current = text;

  const replaceCategory = (pattern: RegExp, replacement: string, category: string) => {
    const next = current.replace(pattern, replacement);
    if (next !== current) {
      categories.add(category);
      current = next;
    }
  };

  replaceCategory(BEARER_OR_JWT_RE, '[redacted-token]', 'token');
  replaceCategory(SENSITIVE_QUERY_PARAM_RE, '$1[redacted-token]', 'token');
  replaceCategory(EMAIL_RE, '[redacted-email]', 'email');
  replaceCategory(UUID_RE, '[redacted-id]', 'uuid');
  replaceCategory(LABELED_DOCUMENT_ID_RE, '[redacted-document]', 'document');
  replaceCategory(PHONE_RE, '[redacted-phone]', 'phone');

  return {
    sanitizedText: current,
    hadPii: categories.size > 0,
    redactedCategories: [...categories],
  };
}

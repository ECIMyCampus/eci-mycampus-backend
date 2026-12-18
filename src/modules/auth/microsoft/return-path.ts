const DEFAULT_PATH = '/';

/** Control characters (newlines, NUL, etc.) cannot appear in redirect targets or headers. */
const hasControlCharacters = (text: string): boolean =>
  Array.from(text).some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);

/**
 * Validates the internal post-login redirect path. Accepts only relative in-app paths
 * so values like `volver=https://malicious.example` cannot cause an open redirect.
 */
export function safeReturnPath(raw: string | null | undefined): string {
  if (!raw || raw.length > 512) return DEFAULT_PATH;
  // Require a single leading slash: browsers treat "//host" and "/\host" as external origins.
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return DEFAULT_PATH;
  // Reject newlines and control characters to prevent header splitting.
  if (hasControlCharacters(raw)) return DEFAULT_PATH;
  // Reject schemes and hidden backslashes inside the path.
  if (raw.includes('\\') || /^\/[a-z][a-z0-9+.-]*:/i.test(raw)) return DEFAULT_PATH;
  // Avoid redirect loops back into auth entry screens.
  if (/^\/(login|bienvenida)(\/|\?|#|$)/.test(raw)) return DEFAULT_PATH;
  return raw;
}

export interface LexicalModerationResult {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly matchedCategory?: 'profanity' | 'slur' | 'harassment' | 'threat';
}

const LEET_CHAR_MAP: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '@': 'a',
  '$': 's',
  '!': 'i',
};

const REJECTED_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly category: 'profanity' | 'slur' | 'harassment' | 'threat';
}> = [
  {
    category: 'profanity',
    pattern:
      /\b(?:gonorreas?|malparid[oa]s?|hijueputas?|hijeputas?|ijueputas?|jueputas?|hptas?|pirob[oa]s?|garbimbas?|carechimbas?|carevergas?|comemierdas?|mamahuevos?|culicagad[oa]s?|huevon(?:a|es|as)?|guevon(?:a|es|as)?|mierdas?|put[oa]s?|vergas?|pendej[oa]s?)\b/i,
  },
  {
    category: 'profanity',
    // Context-aware match for `hp` avoids false positives on laptop brands such as `portatil HP`.
    pattern: /\b(?:eres\s+un|son\s+unos|que|ese|esos|maldito|perro)\s+hps?\b/i,
  },
  {
    category: 'slur',
    pattern: /\b(?:maricas?|maricon(?:a|es|as)?|zungas?)\b/i,
  },
  {
    category: 'harassment',
    pattern: /\b(?:imbecil(?:es)?|idiotas?|estupid[oa]s?)\b/i,
  },
  {
    category: 'threat',
    pattern: /\b(?:te\s+voy\s+a\s+matar|ojala\s+te\s+mueras|voy\s+a\s+partirte\s+la\s+cara)\b/i,
  },
];

function normalizeForLexicalCheck(rawText: string): string {
  const withoutDiacritics = rawText
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  // Preserve dotted obfuscations like `h.p.` while collapsing intra-word leetspeak separators.
  if (/\bh(?:\s*[.*_-]\s*)p\b/i.test(withoutDiacritics)) {
    return 'hpta';
  }

  return withoutDiacritics
    .split(/\s+/)
    .map((token) => {
      const strippedPunct = token.replace(/[.*_~-]+/g, '');
      const decodedLeet = [...strippedPunct].map((ch) => LEET_CHAR_MAP[ch] ?? ch).join('');
      return decodedLeet.replace(/(.)\1{2,}/g, '$1$1');
    })
    .filter((token) => token.length > 0)
    .join(' ');
}

/**
 * Evaluates Colombian Spanish (`es-CO`) profanity, slurs, harassment, and threats
 * as a pure domain policy for degraded fallback and defense-in-depth screening.
 */
export function evaluateSpanishColombiaLexicon(text: string): LexicalModerationResult {
  const normalized = normalizeForLexicalCheck(text);

  for (const rule of REJECTED_PATTERNS) {
    if (rule.pattern.test(normalized)) {
      return {
        allowed: false,
        reason: 'Tu mensaje contiene lenguaje no permitido.',
        matchedCategory: rule.category,
      };
    }
  }

  return { allowed: true };
}

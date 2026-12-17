import type { ICalendarEventData, ICalendarGenerator } from '../calendar-generator';

export interface ICalendarGeneratorOptions {
  readonly defaultAddress?: string;
  readonly defaultOrganizerEmail?: string;
  readonly defaultOrganizerName?: string;
  readonly uidDomain?: string;
  readonly publicWebUrl?: string;
  readonly prodId?: string;
  readonly clock?: () => Date;
}

const BOGOTA_TIMEZONE = 'America/Bogota';
const MAX_ICAL_LINE_OCTETS = 75;
const FALLBACK_UID_DOMAIN = 'ecimycampus.local';
const DEFAULT_PROD_ID = '-//ECI MyCampus//Calendar Export 1.0//ES';

const BOGOTA_PARTS_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: BOGOTA_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function assertValidDate(date: Date, label: string): void {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Error(`Invalid calendar ${label} timestamp.`);
  }
}

function formatUtcTimestamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

/**
 * Formats an instant as local wall-clock time in `America/Bogota` (`YYYYMMDDTHHMMSS`),
 * independent of the host process `TZ` setting (`MC-RNF-10`, RFC 5545 §3.3.5).
 */
function formatBogotaDateTime(date: Date): string {
  const parts = BOGOTA_PARTS_FORMATTER.formatToParts(date);
  const byType = new Map(parts.map((part) => [part.type, part.value]));
  const year = byType.get('year') ?? '1970';
  const month = byType.get('month') ?? '01';
  const day = byType.get('day') ?? '01';
  const hourNum = Number.parseInt(byType.get('hour') ?? '0', 10) % 24;
  const hour = String(hourNum).padStart(2, '0');
  const minute = byType.get('minute') ?? '00';
  const second = byType.get('second') ?? '00';
  return `${year}${month}${day}T${hour}${minute}${second}`;
}

function stripAsciiControlChars(value: string, keepLineBreaks: boolean): string {
  let result = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const isLineBreak = code === 0x0a || code === 0x0d;
    const isAllowedTab = code === 0x09;
    const isControl = (code <= 0x1f && !isAllowedTab && !(keepLineBreaks && isLineBreak)) || code === 0x7f;
    if (!isControl) {
      result += value[i];
    }
  }
  return result;
}

function escapeIcalText(value: string): string {
  return stripAsciiControlChars(value ?? '', true)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

function sanitizeHeaderValue(value: string): string {
  return stripAsciiControlChars(value ?? '', false).trim();
}

function formatParamValue(value: string): string {
  const clean = sanitizeHeaderValue(value).replace(/"/g, '');
  if (/[;:,]/.test(clean)) {
    return `"${clean}"`;
  }
  return clean;
}

function hasAsciiControlChars(value: string): boolean {
  return stripAsciiControlChars(value, false) !== value || value.includes('\t');
}

/**
 * Extracts a bare email address from either `"Display Name <user@domain>"` or `"user@domain"`.
 * Rejects ASCII control characters and malformed addresses to prevent iCalendar header injection.
 */
export function extractCalendarEmailAddress(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || hasAsciiControlChars(trimmed)) {
    return undefined;
  }
  const bracketMatch = /<([^<>@\s]+@[^<>@\s]+)>/.exec(trimmed);
  const candidate = bracketMatch ? bracketMatch[1]! : trimmed;
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(candidate) ? candidate : undefined;
}

const VALID_DNS_DOMAIN_REGEX =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function sanitizeUidDomain(raw: string): string {
  if (typeof raw !== 'string' || hasAsciiControlChars(raw)) {
    throw new Error('Invalid calendar uidDomain.');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || !VALID_DNS_DOMAIN_REGEX.test(trimmed)) {
    throw new Error('Invalid calendar uidDomain.');
  }
  return trimmed.toLowerCase();
}

function assertValidUidLocalPart(rawId: string): string {
  if (typeof rawId !== 'string' || hasAsciiControlChars(rawId)) {
    throw new Error('Invalid calendar event id.');
  }
  const trimmed = rawId.trim();
  if (!trimmed || trimmed !== rawId || !/^[^\s@:;,/\\]+$/.test(trimmed)) {
    throw new Error('Invalid calendar event id.');
  }
  return trimmed;
}

function sanitizeEmail(raw: string | undefined): string | undefined {
  return extractCalendarEmailAddress(raw);
}

function sanitizeHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const clean = sanitizeHeaderValue(raw);
  try {
    const parsed = new URL(clean);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveUidDomain(
  explicitDomain: string | undefined,
  eventUrl: string | undefined,
  publicWebUrl: string | undefined,
  organizerEmail: string | undefined,
): string {
  if (explicitDomain !== undefined) {
    return sanitizeUidDomain(explicitDomain);
  }

  for (const rawUrl of [eventUrl, publicWebUrl]) {
    const valid = sanitizeHttpUrl(rawUrl);
    if (valid) {
      const hostname = new URL(valid).hostname.toLowerCase();
      if (hostname && !hasAsciiControlChars(hostname) && !/[\s@;:,/\\]/.test(hostname)) {
        return hostname;
      }
    }
  }

  if (organizerEmail && organizerEmail.includes('@')) {
    const emailDomain = organizerEmail.split('@')[1];
    if (emailDomain) {
      return sanitizeUidDomain(emailDomain);
    }
  }

  return FALLBACK_UID_DOMAIN;
}

/**
 * Folds an iCalendar content line at <= 75 UTF-8 octets without splitting multi-byte
 * characters or surrogate pairs (`RFC 5545 §3.1`).
 */
export function foldIcalLine(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= MAX_ICAL_LINE_OCTETS) {
    return line;
  }

  const segments: string[] = [];
  let current = '';
  let currentBytes = 0;
  let limit = MAX_ICAL_LINE_OCTETS;

  for (const ch of line) {
    const charBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + charBytes > limit && current.length > 0) {
      segments.push(current);
      current = ch;
      currentBytes = charBytes;
      limit = MAX_ICAL_LINE_OCTETS - 1; // Leading space occupies 1 octet on continuation lines
    } else {
      current += ch;
      currentBytes += charBytes;
    }
  }

  if (current.length > 0) {
    segments.push(current);
  }

  return segments.join('\r\n ');
}

function resolveIcalStatus(status: string | undefined): 'CONFIRMED' | 'CANCELLED' {
  const normalized = status?.trim().toUpperCase();
  return normalized === 'CANCELADO' || normalized === 'CANCELLED' ? 'CANCELLED' : 'CONFIRMED';
}

export class ICalendarGeneratorService implements ICalendarGenerator {
  private readonly defaultAddress?: string;
  private readonly defaultOrganizerEmail?: string;
  private readonly defaultOrganizerName: string;
  private readonly uidDomain?: string;
  private readonly publicWebUrl?: string;
  private readonly prodId: string;
  private readonly clock: () => Date;

  constructor(options: ICalendarGeneratorOptions = {}) {
    this.defaultAddress = options.defaultAddress?.trim() || undefined;
    this.defaultOrganizerEmail = sanitizeEmail(options.defaultOrganizerEmail);
    this.defaultOrganizerName = options.defaultOrganizerName?.trim() || 'ECI MyCampus';
    this.uidDomain = options.uidDomain !== undefined ? sanitizeUidDomain(options.uidDomain) : undefined;
    this.publicWebUrl = options.publicWebUrl?.trim() || undefined;
    this.prodId = sanitizeHeaderValue(options.prodId || DEFAULT_PROD_ID) || DEFAULT_PROD_ID;
    this.clock = options.clock ?? (() => new Date());
  }

  /**
   * Generates an RFC 5545 compliant iCalendar payload with `VTIMEZONE America/Bogota`,
   * accurate event `STATUS` (`CONFIRMED` / `CANCELLED`), configurable venue address,
   * RFC 5545 text escaping, and 75-octet line folding (`RF-EVT-14`, `MC-RNF-10`).
   */
  generateIcs(event: ICalendarEventData): string {
    assertValidDate(event.startTime, 'startTime');
    assertValidDate(event.endTime, 'endTime');
    if (event.endTime.getTime() < event.startTime.getTime()) {
      throw new Error('Calendar event endTime cannot precede startTime.');
    }

    const uidLocalPart = assertValidUidLocalPart(event.id);
    const now = formatUtcTimestamp(this.clock());
    const dtStart = formatBogotaDateTime(event.startTime);
    const dtEnd = formatBogotaDateTime(event.endTime);
    const safeUrl = sanitizeHttpUrl(event.url);
    const orgEmail = sanitizeEmail(event.organizerEmail) ?? this.defaultOrganizerEmail;
    const orgName = event.organizerName?.trim() || this.defaultOrganizerName;
    const domain = resolveUidDomain(event.uidDomain ?? this.uidDomain, safeUrl, this.publicWebUrl, orgEmail);
    const uid = `${uidLocalPart}@${domain}`;

    const rawLocation = event.location?.trim() ?? '';
    const explicitAddress = event.address?.trim() || undefined;
    const fallbackAddress = event.modality?.toUpperCase() === 'VIRTUAL' ? undefined : this.defaultAddress;
    const extraAddress = explicitAddress ?? fallbackAddress;

    let combinedLocation = rawLocation;
    if (extraAddress) {
      if (!rawLocation) {
        combinedLocation = extraAddress;
      } else if (!rawLocation.toLowerCase().includes(extraAddress.toLowerCase())) {
        combinedLocation = `${rawLocation}, ${extraAddress}`;
      }
    }

    const lines: string[] = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      `PRODID:${this.prodId}`,
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      // America/Bogota is modeled as permanent UTC-05:00 STANDARD (COT) since 1970-01-01.
      // Historical 1992-05-03..1993-04-04 temporary DST (UTC-04:00) is intentionally omitted
      // because campus event schedules are strictly modern/future dates.
      'BEGIN:VTIMEZONE',
      `TZID:${BOGOTA_TIMEZONE}`,
      `X-LIC-LOCATION:${BOGOTA_TIMEZONE}`,
      'BEGIN:STANDARD',
      'TZOFFSETFROM:-0500',
      'TZOFFSETTO:-0500',
      'TZNAME:COT',
      'DTSTART:19700101T000000',
      'END:STANDARD',
      'END:VTIMEZONE',
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTAMP:${now}`,
      ...(event.lastModified instanceof Date && !Number.isNaN(event.lastModified.getTime())
        ? [`LAST-MODIFIED:${formatUtcTimestamp(event.lastModified)}`]
        : []),
      `DTSTART;TZID=${BOGOTA_TIMEZONE}:${dtStart}`,
      `DTEND;TZID=${BOGOTA_TIMEZONE}:${dtEnd}`,
      `SUMMARY:${escapeIcalText(event.title)}`,
      `DESCRIPTION:${escapeIcalText(event.description)}`,
      ...(combinedLocation ? [`LOCATION:${escapeIcalText(combinedLocation)}`] : []),
      ...(orgEmail ? [`ORGANIZER;CN=${formatParamValue(orgName)}:mailto:${orgEmail}`] : []),
      `STATUS:${resolveIcalStatus(event.status)}`,
      ...(typeof event.sequence === 'number' && Number.isInteger(event.sequence) && event.sequence >= 0
        ? [`SEQUENCE:${event.sequence}`]
        : []),
      ...(safeUrl ? [`URL:${safeUrl}`] : []),
      'END:VEVENT',
      'END:VCALENDAR',
    ];

    return lines.map(foldIcalLine).join('\r\n') + '\r\n';
  }
}

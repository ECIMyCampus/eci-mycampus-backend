import { z } from 'zod';

/** Colombia does not observe daylight saving time: UTC-5 year-round. */
const BOGOTA_OFFSET = '-05:00';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Date filter for query schemas. Accepts two formats:
 * - An ISO timestamp with offset (`2026-11-19T10:00:00.000-05:00`): kept as-is.
 * - A calendar date (`2026-11-19`): interpreted in Colombia time (`America/Bogota`).
 *   Lower bounds resolve to 00:00:00.000 and upper bounds to 23:59:59.999 so matching
 *   `startDate` and `endDate` span the whole day without 9 p.m. UTC spillover.
 * Non-existent calendar dates (`2026-02-31`) are rejected.
 */
export const dateFilter = (boundary: 'start' | 'end') =>
  z.preprocess(
    (value) =>
      typeof value === 'string' && DATE_ONLY.test(value)
        ? `${value}T${boundary === 'start' ? '00:00:00.000' : '23:59:59.999'}${BOGOTA_OFFSET}`
        : value,
    z
      .string()
      .datetime({ offset: true, message: 'Usa una fecha ISO con hora o solo el día (YYYY-MM-DD)' })
      .optional(),
  );

const BOGOTA_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Bogota',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Start and end bounds (`00:00:00.000` to `23:59:59.999`) for the Colombia calendar day containing `date`.
 * Independent of server timezone: Azure runs in UTC, where local-time day math would shift >= 7 p.m. events.
 */
export function bogotaDayBounds(date: Date): { start: Date; end: Date } {
  const day = BOGOTA_DAY.format(date); // YYYY-MM-DD in Colombia time
  const start = new Date(`${day}T00:00:00.000${BOGOTA_OFFSET}`);
  return { start, end: new Date(start.getTime() + DAY_MS - 1) };
}

/** Converts `YYYY-MM-DD` to the UTC instant at 00:00:00.000 in Colombia time. */
export function bogotaDayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000${BOGOTA_OFFSET}`);
}

const BOGOTA_PARTS_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Bogota',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/**
 * Formats a UTC instant strictly in `America/Bogota` (`UTC-5`, no DST)
 * with deterministic output regardless of server `TZ` or ICU version.
 * Example: `20/12/2026, 1:30 p. m. (America/Bogota)`.
 */
export function formatBogotaDateTime(date: Date): string {
  const parts = BOGOTA_PARTS_FORMATTER.formatToParts(date);
  const byType = new Map(parts.map((part) => [part.type, part.value]));
  const day = byType.get('day') ?? '01';
  const month = byType.get('month') ?? '01';
  const year = byType.get('year') ?? '1970';
  const rawHour = Number.parseInt(byType.get('hour') ?? '0', 10) % 24;
  const minute = byType.get('minute') ?? '00';
  const period = rawHour >= 12 ? 'p. m.' : 'a. m.';
  const hour12 = rawHour % 12 === 0 ? 12 : rawHour % 12;
  return `${day}/${month}/${year}, ${hour12}:${minute} ${period} (America/Bogota)`;
}

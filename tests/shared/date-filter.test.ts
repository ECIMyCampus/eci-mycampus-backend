import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RadarQuerySchema, MapPinsQuerySchema } from '../../src/modules/radar/models/dto/request/radar.request.dto';
import { bogotaDayBounds, bogotaDayStart, formatBogotaDateTime } from '../../src/shared/utils/date-filter';

describe('radar date filter', () => {
  const parse = (query: Record<string, string>) => RadarQuerySchema.safeParse(query);

  it('accepts date-only strings and interprets them in Colombia time (full day)', () => {
    const result = RadarQuerySchema.parse({ startDate: '2026-11-19', endDate: '2026-11-19' });

    expect(result.startDate).toBe('2026-11-19T00:00:00.000-05:00');
    expect(result.endDate).toBe('2026-11-19T23:59:59.999-05:00');
    // Equivalent to 05:00 UTC on the 19th until 04:59:59.999 UTC on the 20th.
    expect(new Date(result.startDate!).toISOString()).toBe('2026-11-19T05:00:00.000Z');
    expect(new Date(result.endDate!).toISOString()).toBe('2026-11-20T04:59:59.999Z');
  });

  it('still accepts ISO datetime strings untouched', () => {
    expect(RadarQuerySchema.parse({ startDate: '2026-11-19T10:30:00.000Z' }).startDate).toBe('2026-11-19T10:30:00.000Z');
    expect(RadarQuerySchema.parse({ endDate: '2026-11-19T10:30:00-05:00' }).endDate).toBe('2026-11-19T10:30:00-05:00');
  });

  it('dates remain optional', () => {
    expect(RadarQuerySchema.parse({}).startDate).toBeUndefined();
    expect(RadarQuerySchema.parse({}).endDate).toBeUndefined();
  });

  it.each(['2026-13-40', '2026-02-31', '19-11-2026', 'ayer', '2026-11-19T25:00:00Z', ''])(
    'rejects %j',
    (value) => {
      expect(parse({ startDate: value }).success).toBe(false);
    },
  );

  it('map pins also accept date-only strings', () => {
    expect(MapPinsQuerySchema.parse({ date: '2026-11-19' }).date).toBe('2026-11-19T00:00:00.000-05:00');
    expect(MapPinsQuerySchema.parse({}).date).toBeUndefined();
  });
});

describe('day boundaries in Colombia time', () => {
  it('a 9 p.m. Colombia event (already next day in UTC) counts toward Colombia day', () => {
    const evento = new Date('2030-03-10T21:00:00-05:00'); // 2030-03-11T02:00Z
    const { start, end } = bogotaDayBounds(evento);

    expect(start.toISOString()).toBe('2030-03-10T05:00:00.000Z');
    expect(end.toISOString()).toBe('2030-03-11T04:59:59.999Z');
    expect(evento >= start && evento <= end).toBe(true);
  });

  it('a 1 a.m. Colombia event belongs to that Colombia day even though in UTC it is early morning', () => {
    const { start } = bogotaDayBounds(new Date('2030-03-10T01:00:00-05:00'));

    expect(start.toISOString()).toBe('2030-03-10T05:00:00.000Z');
  });

  it('day boundary is exact: 00:00 starts the next day', () => {
    expect(bogotaDayBounds(new Date('2030-03-11T00:00:00-05:00')).start.toISOString()).toBe('2030-03-11T05:00:00.000Z');
    expect(bogotaDayBounds(new Date('2030-03-10T23:59:59.999-05:00')).start.toISOString()).toBe('2030-03-10T05:00:00.000Z');
  });

  it('bogotaDayStart converts YYYY-MM-DD into the start of that day in Colombia', () => {
    expect(bogotaDayStart('2030-03-10').toISOString()).toBe('2030-03-10T05:00:00.000Z');
  });

  it('produces exact same day start/end bounds and late-night events inside a TZ=UTC process', () => {
    const root = join(__dirname, '..', '..');
    const script = `
      import { dateFilter, bogotaDayBounds, bogotaDayStart } from './src/shared/utils/date-filter';
      const parsedStart = dateFilter('start').parse('2030-07-10');
      const parsedEnd = dateFilter('end').parse('2030-07-10');
      const startIso = new Date(parsedStart).toISOString();
      const endIso = new Date(parsedEnd).toISOString();
      const nightEvent = new Date('2030-07-10T23:30:00.000-05:00');
      const bounds = bogotaDayBounds(nightEvent);
      console.log(JSON.stringify({
        tz: process.env.TZ,
        offsetMinutes: new Date('2030-07-10T12:00:00Z').getTimezoneOffset(),
        startIso,
        endIso,
        dayStartIso: bogotaDayStart('2030-07-10').toISOString(),
        boundsStart: bounds.start.toISOString(),
        boundsEnd: bounds.end.toISOString(),
        nightIncludedInSameDay: nightEvent.toISOString() >= startIso && nightEvent.toISOString() <= endIso,
      }));
    `;
    const stdout = execFileSync(
      process.execPath,
      [join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), '-e', script],
      {
        cwd: root,
        env: { ...process.env, TZ: 'UTC' },
        encoding: 'utf8',
      },
    );

    const observed = JSON.parse(stdout.trim()) as {
      tz: string;
      offsetMinutes: number;
      startIso: string;
      endIso: string;
      dayStartIso: string;
      boundsStart: string;
      boundsEnd: string;
      nightIncludedInSameDay: boolean;
    };

    expect(observed.tz).toBe('UTC');
    expect(observed.offsetMinutes).toBe(0);
    expect(observed.startIso).toBe('2030-07-10T05:00:00.000Z');
    expect(observed.endIso).toBe('2030-07-11T04:59:59.999Z');
    expect(observed.dayStartIso).toBe('2030-07-10T05:00:00.000Z');
    expect(observed.boundsStart).toBe('2030-07-10T05:00:00.000Z');
    expect(observed.boundsEnd).toBe('2030-07-11T04:59:59.999Z');
    expect(observed.nightIncludedInSameDay).toBe(true);
  });

  it('formatBogotaDateTime formats UTC timestamps in America/Bogota deterministically even with TZ=UTC', () => {
    const afternoonUtc = new Date('2026-12-20T18:30:00.000Z'); // 1:30 p. m. en Colombia
    const lateNightUtc = new Date('2026-12-21T02:15:00.000Z'); // 20/12 9:15 p. m. en Colombia
    const noonUtc = new Date('2026-12-20T17:00:00.000Z'); // 12:00 p. m. en Colombia
    const midnightUtc = new Date('2026-12-20T05:00:00.000Z'); // 12:00 a. m. en Colombia

    expect(formatBogotaDateTime(afternoonUtc)).toBe('20/12/2026, 1:30 p. m. (America/Bogota)');
    expect(formatBogotaDateTime(lateNightUtc)).toBe('20/12/2026, 9:15 p. m. (America/Bogota)');
    expect(formatBogotaDateTime(noonUtc)).toBe('20/12/2026, 12:00 p. m. (America/Bogota)');
    expect(formatBogotaDateTime(midnightUtc)).toBe('20/12/2026, 12:00 a. m. (America/Bogota)');

    const root = join(__dirname, '..', '..');
    const formattedInUtc = execFileSync(
      process.execPath,
      [
        join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
        '-e',
        `import { formatBogotaDateTime } from './src/shared/utils/date-filter'; console.log(formatBogotaDateTime(new Date('2026-12-21T02:15:00.000Z')));`,
      ],
      { cwd: root, env: { ...process.env, TZ: 'UTC' }, encoding: 'utf8' },
    ).trim();

    expect(formattedInUtc).toBe('20/12/2026, 9:15 p. m. (America/Bogota)');
  });
});

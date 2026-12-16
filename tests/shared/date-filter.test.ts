import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RadarQuerySchema, MapPinsQuerySchema } from '../../src/modules/radar/models/dto/request/radar.request.dto';
import { bogotaDayBounds, bogotaDayStart, formatBogotaDateTime } from '../../src/shared/utils/date-filter';

describe('filtro de fechas del radar', () => {
  const parse = (query: Record<string, string>) => RadarQuerySchema.safeParse(query);

  it('acepta solo el día y lo entiende en hora de Colombia (todo el día)', () => {
    const result = RadarQuerySchema.parse({ startDate: '2026-11-19', endDate: '2026-11-19' });

    expect(result.startDate).toBe('2026-11-19T00:00:00.000-05:00');
    expect(result.endDate).toBe('2026-11-19T23:59:59.999-05:00');
    // Equivale a 05:00 UTC del 19 hasta las 04:59:59.999 UTC del 20.
    expect(new Date(result.startDate!).toISOString()).toBe('2026-11-19T05:00:00.000Z');
    expect(new Date(result.endDate!).toISOString()).toBe('2026-11-20T04:59:59.999Z');
  });

  it('sigue aceptando la fecha ISO con hora, sin tocarla', () => {
    expect(RadarQuerySchema.parse({ startDate: '2026-11-19T10:30:00.000Z' }).startDate).toBe('2026-11-19T10:30:00.000Z');
    expect(RadarQuerySchema.parse({ endDate: '2026-11-19T10:30:00-05:00' }).endDate).toBe('2026-11-19T10:30:00-05:00');
  });

  it('las fechas siguen siendo opcionales', () => {
    expect(RadarQuerySchema.parse({}).startDate).toBeUndefined();
    expect(RadarQuerySchema.parse({}).endDate).toBeUndefined();
  });

  it.each(['2026-13-40', '2026-02-31', '19-11-2026', 'ayer', '2026-11-19T25:00:00Z', ''])(
    'rechaza %j',
    (value) => {
      expect(parse({ startDate: value }).success).toBe(false);
    },
  );

  it('los pines del mapa también aceptan solo el día', () => {
    expect(MapPinsQuerySchema.parse({ date: '2026-11-19' }).date).toBe('2026-11-19T00:00:00.000-05:00');
    expect(MapPinsQuerySchema.parse({}).date).toBeUndefined();
  });
});

describe('límites del día en hora de Colombia', () => {
  it('un evento de las 9 p. m. de Colombia (ya es el día siguiente en UTC) cuenta como del día de Colombia', () => {
    const evento = new Date('2030-03-10T21:00:00-05:00'); // 2030-03-11T02:00Z
    const { start, end } = bogotaDayBounds(evento);

    expect(start.toISOString()).toBe('2030-03-10T05:00:00.000Z');
    expect(end.toISOString()).toBe('2030-03-11T04:59:59.999Z');
    expect(evento >= start && evento <= end).toBe(true);
  });

  it('un evento de la 1 a. m. de Colombia es del día de Colombia, aunque en UTC sea de la madrugada', () => {
    const { start } = bogotaDayBounds(new Date('2030-03-10T01:00:00-05:00'));

    expect(start.toISOString()).toBe('2030-03-10T05:00:00.000Z');
  });

  it('el límite del día es exacto: a las 00:00 empieza el día siguiente', () => {
    expect(bogotaDayBounds(new Date('2030-03-11T00:00:00-05:00')).start.toISOString()).toBe('2030-03-11T05:00:00.000Z');
    expect(bogotaDayBounds(new Date('2030-03-10T23:59:59.999-05:00')).start.toISOString()).toBe('2030-03-10T05:00:00.000Z');
  });

  it('bogotaDayStart convierte YYYY-MM-DD en el inicio de ese día en Colombia', () => {
    expect(bogotaDayStart('2030-03-10').toISOString()).toBe('2030-03-10T05:00:00.000Z');
  });

  it('produce exactamente los mismos límites de inicio/fin de día y eventos nocturnos en un proceso con TZ=UTC', () => {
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

  it('formatBogotaDateTime formatea fechas UTC en America/Bogota de forma determinista incluso con TZ=UTC', () => {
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

import { describe, expect, it } from 'vitest';
import { RadarQuerySchema, MapPinsQuerySchema } from '../../src/modules/radar/models/dto/request/radar.request.dto';
import { bogotaDayBounds, bogotaDayStart } from '../../src/shared/utils/date-filter';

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
});

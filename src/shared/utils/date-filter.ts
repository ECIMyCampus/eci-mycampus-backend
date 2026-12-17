import { z } from 'zod';

/** Colombia no usa horario de verano: UTC-5 todo el año. */
const BOGOTA_OFFSET = '-05:00';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Filtro de fecha para consultas. Acepta dos formas:
 * - Una fecha ISO con hora y desfase (`2026-11-19T10:00:00.000-05:00`): se usa tal cual.
 * - Solo el día (`2026-11-19`): se interpreta en hora de Colombia. Como límite inicial vale desde
 *   las 00:00 de ese día; como límite final, hasta las 23:59:59.999. Así `startDate` y `endDate`
 *   iguales piden "todo ese día", sin que un evento de las 9 p. m. caiga en el día siguiente por la zona horaria.
 * El resultado siempre es una fecha ISO con desfase. Un día que no existe (`2026-02-31`) se rechaza.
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
 * Límites del día de Colombia que contiene `date`: de las 00:00:00.000 a las 23:59:59.999 (hora de Colombia).
 * No depende de la zona horaria del servidor: en Azure corre en UTC, y calcular "el día" con la hora local del
 * servidor movería a otro día los eventos de las 7 p. m. en adelante.
 */
export function bogotaDayBounds(date: Date): { start: Date; end: Date } {
  const day = BOGOTA_DAY.format(date); // YYYY-MM-DD, en hora de Colombia
  const start = new Date(`${day}T00:00:00.000${BOGOTA_OFFSET}`);
  return { start, end: new Date(start.getTime() + DAY_MS - 1) };
}

/** Convierte `YYYY-MM-DD` en el instante en que empieza ese día en Colombia. */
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
 * Formatea un instante UTC estrictamente en zona horaria `America/Bogota` (`UTC-5` sin horario de verano)
 * con salida determinista independiente del `TZ` o versión ICU del servidor.
 * Ejemplo: `20/12/2026, 1:30 p. m. (America/Bogota)`.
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

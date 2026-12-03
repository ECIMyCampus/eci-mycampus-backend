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

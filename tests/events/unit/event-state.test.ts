import { describe, expect, it } from 'vitest';
import { BusinessRuleException, InvalidStateException } from '../../../src/shared/errors/app.exception';
import { buildEvent, NOW } from '../support/fixtures';

describe('Event · máquina de estados y ciclo de vida (State Pattern, RN-004, RN-008, RN-009)', () => {
  it('RF-EVT-01 - un organizador autorizado publica directamente al enviar el borrador', () => {
    const event = buildEvent({ status: 'BORRADOR' });
    event.submit(true);
    expect(event.status).toBe('PUBLICADO');
  });

  it('RF-EVT-01 - un organizador no autorizado deja el evento PENDIENTE_APROBACION', () => {
    const event = buildEvent({ status: 'BORRADOR' });
    event.submit(false);
    expect(event.status).toBe('PENDIENTE_APROBACION');
  });

  it('RF-MOD-01 - un moderador aprueba un evento pendiente', () => {
    const event = buildEvent({ status: 'PENDIENTE_APROBACION' });
    event.approve();
    expect(event.status).toBe('PUBLICADO');
  });

  it('RF-MOD-02 - rechazar guarda el motivo y deja el evento RECHAZADO', () => {
    const event = buildEvent({ status: 'PENDIENTE_APROBACION' });
    event.reject('Contenido no acorde a la política institucional');
    expect(event.status).toBe('RECHAZADO');
    expect(event.rejectionReason).toBe('Contenido no acorde a la política institucional');
  });

  it('RF-EVT-05, RN-004 - cancelar guarda el motivo y transiciona a CANCELADO de forma irreversible', () => {
    const event = buildEvent({ status: 'PUBLICADO' });
    event.cancel('Docente incapacitado por fuerza mayor');
    expect(event.status).toBe('CANCELADO');
    expect(event.cancellationReason).toBe('Docente incapacitado por fuerza mayor');
    expect(() => event.approve()).toThrow(InvalidStateException);
  });

  it('RF-EVT-06, RN-008, RN-009 - amplía horario sin mutar originalEndTime y respetando tope de 4 horas', () => {
    const startTime = new Date('2026-11-20T10:00:00.000Z');
    const endTime = new Date('2026-11-20T12:00:00.000Z');
    const event = buildEvent({ startTime, endTime, originalEndTime: endTime });

    // Ampliación válida (2 horas más)
    const validExtended = new Date('2026-11-20T14:00:00.000Z');
    event.extendEndTime(validExtended);
    expect(event.endTime.toISOString()).toBe(validExtended.toISOString());
    expect(event.originalEndTime.toISOString()).toBe(endTime.toISOString()); // RN-009 inmutable

    // Rechazo si supera 4 horas (original + 5 horas)
    const tooLong = new Date('2026-11-20T17:01:00.000Z');
    expect(() => event.extendEndTime(tooLong)).toThrow(BusinessRuleException);
  });

  it('RF-EVT-13 - reubicación logística retorna evento a PUBLICADO con nueva ubicación', () => {
    const event = buildEvent({ status: 'REUBICACION_LOGISTICA_PENDIENTE' });
    event.relocate('BLQ-B', 'Aula B-201');
    expect(event.status).toBe('PUBLICADO');
    expect(event.buildingId).toBe('BLQ-B');
    expect(event.specificLocation).toBe('Aula B-201');
  });

  it('RF-EVT-08 - duplicar actividad genera copia en BORRADOR con nuevas fechas', () => {
    const event = buildEvent();
    const newStart = new Date('2026-12-01T10:00:00.000Z');
    const newEnd = new Date('2026-12-01T12:00:00.000Z');
    const clone = event.cloneWithNewDates(newStart, newEnd);

    expect(clone.status).toBe('BORRADOR');
    expect(clone.title).toContain('(Copia)');
    expect(clone.startTime.toISOString()).toBe(newStart.toISOString());
    expect(clone.endTime.toISOString()).toBe(newEnd.toISOString());
  });

  it.each(['RECHAZADO', 'CANCELADO', 'ARCHIVADO'] as const)(
    'los estados terminales (%s) bloquean cualquier transición con 422',
    (status) => {
      const event = buildEvent({ status });
      expect(() => event.approve()).toThrow(InvalidStateException);
      expect(() => event.cancel()).toThrow(InvalidStateException);
      expect(() => event.submit(true)).toThrow(InvalidStateException);
      expect(() => event.assertAcceptsRegistrations()).toThrow(InvalidStateException);
    },
  );

  it('RN-007 - calcula el estado temporal respecto al reloj', () => {
    const event = buildEvent({
      startTime: new Date('2026-11-10T14:00:00.000Z'),
      endTime: new Date('2026-11-10T16:00:00.000Z'),
    });
    expect(event.getTemporalStatus(new Date('2026-11-10T13:00:00.000Z'))).toBe('PROXIMO');
    expect(event.getTemporalStatus(NOW)).toBe('EN_CURSO');
    expect(event.getTemporalStatus(new Date('2026-11-10T17:00:00.000Z'))).toBe('FINALIZADO');
  });
});

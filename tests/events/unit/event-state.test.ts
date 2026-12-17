import { describe, expect, it } from 'vitest';
import { EVENT_STATUSES } from '../../../src/modules/events/models/domain/enums';
import { EventStateFactory } from '../../../src/modules/events/models/domain/state/event-state.factory';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  InvalidStateException,
} from '../../../src/shared/errors/app.exception';
import { buildEvent, NOW } from '../support/fixtures';

describe('Event · máquina de estados y ciclo de vida (State Pattern, D-03, RN-049)', () => {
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

  it.each(['BORRADOR', 'PENDIENTE_APROBACION', 'PUBLICADO'] as const)(
    'D-11 / RN-004 - cancelar en estado %s exige motivo obligatorio válido y no muta estado si falla',
    (status) => {
      for (const badReason of ['', '   ', 'abcd']) {
        const event = buildEvent({ status });
        expect(() => event.cancel(badReason)).toThrow(BadRequestException);
        expect(event.status).toBe(status);
        expect(event.cancellationReason).toBeNull();
      }
    },
  );

  it('MC-EVT-RF-04A, MC-RN-049 - amplía horario hasta exactamente +2 horas sin mutar originalEndTime y rechaza +2h01m', () => {
    const startTime = new Date('2026-11-20T10:00:00.000Z');
    const endTime = new Date('2026-11-20T12:00:00.000Z');
    const event = buildEvent({ startTime, endTime, originalEndTime: endTime });

    // Ampliación acumulada válida de exactamente 2 horas
    const exactTwoHours = new Date('2026-11-20T14:00:00.000Z');
    event.extendEndTime(exactTwoHours);
    expect(event.endTime.toISOString()).toBe(exactTwoHours.toISOString());
    expect(event.originalEndTime.toISOString()).toBe(endTime.toISOString()); // originalEndTime inmutable

    // Rechazo estricto al superar 2 horas acumuladas (2 h 01 min)
    const twoHoursOneMinute = new Date('2026-11-20T14:01:00.000Z');
    expect(() => event.extendEndTime(twoHoursOneMinute)).toThrow(BusinessRuleException);
  });

  it('D-03 - reubicación o cambio de horario/lugar en PUBLICADO exige aprobación si no tiene PUBLICADOR/APROBADOR', () => {
    const nonAuthorizedEvent = buildEvent({ status: 'PUBLICADO' });
    nonAuthorizedEvent.relocate('BLQ-B', 'Aula B-201', false);
    expect(nonAuthorizedEvent.status).toBe('PENDIENTE_APROBACION');
    expect(nonAuthorizedEvent.buildingId).toBe('BLQ-B');
    expect(nonAuthorizedEvent.specificLocation).toBe('Aula B-201');

    const authorizedEvent = buildEvent({ status: 'PUBLICADO' });
    authorizedEvent.relocate('BLQ-B', 'Aula B-202', true);
    expect(authorizedEvent.status).toBe('PUBLICADO');
    expect(authorizedEvent.buildingId).toBe('BLQ-B');
    expect(authorizedEvent.specificLocation).toBe('Aula B-202');

    const rescheduledEvent = buildEvent({ status: 'PUBLICADO' });
    rescheduledEvent.handleScheduleOrLocationChange(false);
    expect(rescheduledEvent.status).toBe('PENDIENTE_APROBACION');
  });

  it('PR-2.1 - EventStateFactory soporta exclusivamente los 6 estados vigentes sin REUBICACION_LOGISTICA_PENDIENTE', () => {
    expect(EVENT_STATUSES).toEqual([
      'BORRADOR',
      'PENDIENTE_APROBACION',
      'PUBLICADO',
      'RECHAZADO',
      'CANCELADO',
      'ARCHIVADO',
    ]);
    for (const status of EVENT_STATUSES) {
      expect(EventStateFactory.fromStatus(status).status).toBe(status);
    }
  });

  it('MC-EVT-RF-03, MC-RN-047 - rechaza reducción de aforo por debajo de inscritos confirmados y recalcula cupos', () => {
    const event = buildEvent({ maxCapacity: 30, availableCapacity: 20 });
    expect(() => event.adjustCapacity(9, 10)).toThrow(ConflictException);

    event.adjustCapacity(15, 10);
    expect(event.maxCapacity).toBe(15);
    expect(event.availableCapacity).toBe(5);
  });

  it('MC-EVT-RF-04D, MC-RN-053 - duplicar actividad genera copia limpia en BORRADOR con nuevas fechas', () => {
    const event = buildEvent({
      maxCapacity: 50,
      availableCapacity: 12,
      isFeatured: true,
      rejectionReason: 'Motivo previo',
      cancellationReason: 'Cancelación previa',
    });
    const newStart = new Date('2026-12-01T10:00:00.000Z');
    const newEnd = new Date('2026-12-01T12:00:00.000Z');
    const clone = event.cloneWithNewDates(newStart, newEnd);

    expect(clone.status).toBe('BORRADOR');
    expect(clone.title).toContain('(Copia)');
    expect(clone.startTime.toISOString()).toBe(newStart.toISOString());
    expect(clone.endTime.toISOString()).toBe(newEnd.toISOString());
    expect(clone.originalEndTime.toISOString()).toBe(newEnd.toISOString());
    expect(clone.availableCapacity).toBe(50);
    expect(clone.isFeatured).toBe(false);
    expect(clone.rejectionReason).toBeNull();
    expect(clone.cancellationReason).toBeNull();
  });

  it('MC-RN-045, MC-RN-054 - RECHAZADO permite corregir y reenviar (submit) limpiando rejectionReason pero bloquea approve/cancel/inscripciones', () => {
    const plainRejected = buildEvent({ status: 'RECHAZADO', rejectionReason: 'Falta aval de bienestar' });
    expect(() => plainRejected.approve()).toThrow(InvalidStateException);
    expect(() => plainRejected.cancel('Motivo válido en rechazo')).toThrow(InvalidStateException);
    expect(() => plainRejected.assertAcceptsRegistrations()).toThrow(InvalidStateException);
    expect(() => plainRejected.assertAcceptsReports()).toThrow(InvalidStateException);

    plainRejected.submit(false);
    expect(plainRejected.status).toBe('PENDIENTE_APROBACION');
    expect(plainRejected.rejectionReason).toBeNull();

    const pubRejected = buildEvent({ status: 'RECHAZADO', rejectionReason: 'Ajustar horario' });
    pubRejected.submit(true);
    expect(pubRejected.status).toBe('PUBLICADO');
    expect(pubRejected.rejectionReason).toBeNull();
  });

  it.each(['CANCELADO', 'ARCHIVADO'] as const)(
    'los estados terminales (%s) bloquean cualquier transición con 422',
    (status) => {
      const event = buildEvent({ status });
      expect(() => event.approve()).toThrow(InvalidStateException);
      expect(() => event.cancel('Motivo válido en terminal')).toThrow(InvalidStateException);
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

  it('PR-3.6 - archive(now) exige endTime + 7 días < now estricto, limpia isFeatured y rechaza estados no PUBLICADO', () => {
    const endTime = new Date('2026-12-01T18:00:00.000Z');
    const exactSevenDays = new Date('2026-12-08T18:00:00.000Z');
    const pastSevenDays = new Date('2026-12-08T18:00:00.001Z');

    const event = buildEvent({
      status: 'PUBLICADO',
      startTime: new Date('2026-12-01T16:00:00.000Z'),
      endTime,
      originalEndTime: endTime,
      isFeatured: true,
    });

    // Frontera exacta (= 7 días): NO archiva todavía
    expect(() => event.archive(exactSevenDays)).toThrow(BusinessRuleException);
    expect(event.status).toBe('PUBLICADO');
    expect(event.isFeatured).toBe(true);

    // Superada la frontera (+7 días + 1 ms): archiva y limpia destacado
    event.archive(pastSevenDays);
    expect(event.status).toBe('ARCHIVADO');
    expect(event.isFeatured).toBe(false);

    for (const status of ['BORRADOR', 'PENDIENTE_APROBACION', 'RECHAZADO', 'CANCELADO', 'ARCHIVADO'] as const) {
      const other = buildEvent({ status, endTime, originalEndTime: endTime });
      expect(() => other.archive(pastSevenDays)).toThrow(InvalidStateException);
    }
  });
});

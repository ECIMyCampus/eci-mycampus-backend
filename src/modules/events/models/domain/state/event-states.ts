import type { Event } from '../event';
import { AbstractEventState } from './event-state';

/** BORRADOR: puede enviarse (publicación directa o a moderación), editarse/reubicarse o cancelarse. */
export class BorradorState extends AbstractEventState {
  readonly status = 'BORRADOR' as const;

  override submit(event: Event, isAuthorizedOrganizer: boolean): void {
    event.transitionTo(isAuthorizedOrganizer ? 'PUBLICADO' : 'PENDIENTE_APROBACION');
  }

  override cancel(event: Event, reason?: string): void {
    if (reason) event.registerCancellationReason(reason);
    event.transitionTo('CANCELADO');
  }

  override relocate(event: Event, newBuildingId: string, newSpecificLocation: string): void {
    event.applyRelocation(newBuildingId, newSpecificLocation);
  }

  override handleScheduleOrLocationChange(): void {
    // Keeps BORRADOR until explicitly submitted.
  }
}

/** PENDIENTE_APROBACION: un moderador lo aprueba o rechaza; el organizador puede cancelarlo o ajustar detalles antes del dictamen. */
export class PendienteAprobacionState extends AbstractEventState {
  readonly status = 'PENDIENTE_APROBACION' as const;

  override approve(event: Event): void {
    event.transitionTo('PUBLICADO');
  }

  override reject(event: Event, reason: string): void {
    event.registerRejectionReason(reason);
    event.transitionTo('RECHAZADO');
  }

  override cancel(event: Event, reason?: string): void {
    if (reason) event.registerCancellationReason(reason);
    event.transitionTo('CANCELADO');
  }

  override relocate(event: Event, newBuildingId: string, newSpecificLocation: string): void {
    event.applyRelocation(newBuildingId, newSpecificLocation);
  }

  override handleScheduleOrLocationChange(): void {
    // Already awaiting moderation decision under D-03.
  }
}

/** PUBLICADO: visible en el Radar; admite inscripciones y denuncias; aplica D-03 si cambia fecha, hora o lugar sin PUBLICADOR/APROBADOR. */
export class PublicadoState extends AbstractEventState {
  readonly status = 'PUBLICADO' as const;

  override cancel(event: Event, reason?: string): void {
    if (reason) event.registerCancellationReason(reason);
    event.transitionTo('CANCELADO');
  }

  override relocate(
    event: Event,
    newBuildingId: string,
    newSpecificLocation: string,
    isAuthorizedOrganizer = false,
  ): void {
    event.applyRelocation(newBuildingId, newSpecificLocation);
    if (!isAuthorizedOrganizer) {
      event.transitionTo('PENDIENTE_APROBACION');
    }
  }

  override handleScheduleOrLocationChange(event: Event, isAuthorizedOrganizer: boolean): void {
    if (!isAuthorizedOrganizer) {
      event.transitionTo('PENDIENTE_APROBACION');
    }
  }

  override assertAcceptsRegistrations(): void {
    // Permitido.
  }

  override assertAcceptsReports(): void {
    // Permitido.
  }
}

/** RECHAZADO: permite edición y reenvío para revisión conservando el UUID (MC-RN-045 / MC-RN-054). */
export class RechazadoState extends AbstractEventState {
  readonly status = 'RECHAZADO' as const;

  override submit(event: Event, isAuthorizedOrganizer: boolean): void {
    event.clearRejectionReason();
    event.transitionTo(isAuthorizedOrganizer ? 'PUBLICADO' : 'PENDIENTE_APROBACION');
  }

  override handleScheduleOrLocationChange(): void {
    // Preserves RECHAZADO when organizer adjusts rejected metadata without submitting.
  }
}

export class CanceladoState extends AbstractEventState {
  readonly status = 'CANCELADO' as const;
}

export class ArchivadoState extends AbstractEventState {
  readonly status = 'ARCHIVADO' as const;
}

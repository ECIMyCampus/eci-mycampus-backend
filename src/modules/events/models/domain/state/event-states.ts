import type { Event } from '../event';
import { BusinessRuleException } from '../../../../../shared/errors/app.exception';
import { ARCHIVE_AFTER_END_MS, AbstractEventState } from './event-state';

/** BORRADOR: may be submitted (direct publish or moderation), edited/relocated, or cancelled. */
export class BorradorState extends AbstractEventState {
  readonly status = 'BORRADOR' as const;

  override submit(event: Event, isAuthorizedOrganizer: boolean): void {
    event.transitionTo(isAuthorizedOrganizer ? 'PUBLICADO' : 'PENDIENTE_APROBACION');
  }

  override cancel(event: Event, reason: string): void {
    event.registerCancellationReason(reason);
    event.setFeatured(false);
    event.transitionTo('CANCELADO');
  }

  override relocate(event: Event, newBuildingId: string, newSpecificLocation: string): void {
    event.applyRelocation(newBuildingId, newSpecificLocation);
  }

  override handleScheduleOrLocationChange(): void {
    // Keeps BORRADOR until explicitly submitted.
  }
}

/** PENDIENTE_APROBACION: moderators approve or reject; organizer may cancel or tweak details before review. */
export class PendienteAprobacionState extends AbstractEventState {
  readonly status = 'PENDIENTE_APROBACION' as const;

  override approve(event: Event): void {
    event.transitionTo('PUBLICADO');
  }

  override reject(event: Event, reason: string): void {
    event.registerRejectionReason(reason);
    event.transitionTo('RECHAZADO');
  }

  override cancel(event: Event, reason: string): void {
    event.registerCancellationReason(reason);
    event.setFeatured(false);
    event.transitionTo('CANCELADO');
  }

  override relocate(event: Event, newBuildingId: string, newSpecificLocation: string): void {
    event.applyRelocation(newBuildingId, newSpecificLocation);
  }

  override handleScheduleOrLocationChange(): void {
    // Already awaiting moderation decision under D-03.
  }
}

/** PUBLICADO: visible in Radar; accepts registrations and reports; applies D-03 if schedule or venue changes without PUBLICADOR/APROBADOR. */
export class PublicadoState extends AbstractEventState {
  readonly status = 'PUBLICADO' as const;

  override cancel(event: Event, reason: string): void {
    event.registerCancellationReason(reason);
    event.setFeatured(false);
    event.transitionTo('CANCELADO');
  }

  override archive(event: Event, now: Date): void {
    if (event.endTime.getTime() + ARCHIVE_AFTER_END_MS >= now.getTime()) {
      throw new BusinessRuleException(
        'Solo pueden archivarse eventos cuya fecha de finalización haya superado los 7 días.',
      );
    }
    event.setFeatured(false);
    event.transitionTo('ARCHIVADO');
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
    // Allowed.
  }

  override assertAcceptsReports(): void {
    // Allowed.
  }
}

/** RECHAZADO: permits editing and resubmission for review while preserving the UUID (MC-RN-045 / MC-RN-054). */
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

  override archive(event: Event, now: Date): void {
    const reference = event.updatedAt ?? event.endTime;
    if (reference.getTime() + ARCHIVE_AFTER_END_MS >= now.getTime()) {
      throw new BusinessRuleException(
        'Solo pueden archivarse eventos cancelados cuya última actualización haya superado los 7 días.',
      );
    }
    event.setFeatured(false);
    event.transitionTo('ARCHIVADO');
  }
}

export class ArchivadoState extends AbstractEventState {
  readonly status = 'ARCHIVADO' as const;
}

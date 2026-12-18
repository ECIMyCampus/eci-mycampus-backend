import type { EventStatus } from '../enums';
import type { EventState } from './event-state';
import {
  ArchivadoState,
  BorradorState,
  CanceladoState,
  PendienteAprobacionState,
  PublicadoState,
  RechazadoState,
} from './event-states';

/**
 * Simple Factory resolving the `EventState` singleton from the persisted `EventStatus` enum.
 * State objects are stateless and safely reused across requests; `Record<EventStatus, ...>`
 * ensures compile-time exhaustiveness across all lifecycle states.
 */
const STATES: Record<EventStatus, EventState> = {
  BORRADOR: new BorradorState(),
  PENDIENTE_APROBACION: new PendienteAprobacionState(),
  PUBLICADO: new PublicadoState(),
  RECHAZADO: new RechazadoState(),
  CANCELADO: new CanceladoState(),
  ARCHIVADO: new ArchivadoState(),
};

export const EventStateFactory = {
  fromStatus(status: EventStatus): EventState {
    return STATES[status];
  },
};


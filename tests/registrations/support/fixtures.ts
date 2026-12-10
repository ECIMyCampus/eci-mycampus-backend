import {
  ConflictException,
  UnauthorizedException,
} from '../../../src/shared/errors/app.exception';
import {
  assertCancellationAllowed,
  assertEventAllowsRegistration,
  assertEventExistsForCancellation,
  type RegistrationEventSnapshot,
} from '../../../src/modules/registrations/models/domain/registration-rules';
import type {
  AttendeeItemDTO,
  FavoriteItemDTO,
  RegistrationResponseDTO,
} from '../../../src/modules/registrations/models/dto/response/registration.response.dto';
import type {
  CancelRegistrationOutcome,
  CancelRegistrationRepoParams,
  EventRegistrationDetails,
  IRegistrationRepository,
  ReserveSeatRepoParams,
} from '../../../src/modules/registrations/repositories/registration.repository';

export type InMemoryRegistrationEvent = Omit<
  EventRegistrationDetails,
  'accessType' | 'requiresRegistration' | 'facultyId'
> & {
  accessType?: string;
  requiresRegistration?: boolean;
  facultyId?: string | null;
};

export class InMemoryRegistrationRepository implements IRegistrationRepository {
  events: InMemoryRegistrationEvent[] = [];
  registrations: RegistrationResponseDTO[] = [];
  favorites: { eventId: string; userId: string; createdAt: string }[] = [];
  attendeesMap: Map<string, AttendeeItemDTO[]> = new Map();
  users = new Map<string, { isActive: boolean; facultyId: string | null }>();
  private queue: Promise<void> = Promise.resolve();

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private toSnapshot(raw: InMemoryRegistrationEvent): RegistrationEventSnapshot {
    return {
      ...raw,
      accessType: raw.accessType ?? 'REGISTRO_PREVIO',
      requiresRegistration: raw.requiresRegistration ?? true,
      facultyId: raw.facultyId ?? null,
    };
  }

  async findEventForRegistration(eventId: string): Promise<EventRegistrationDetails | null> {
    const found = this.events.find((e) => e.id === eventId);
    return found ? this.toSnapshot(found) : null;
  }

  async findUserRegistration(eventId: string, userId: string): Promise<RegistrationResponseDTO | null> {
    return this.registrations.find((r) => r.eventId === eventId && r.userId === userId) ?? null;
  }

  async reserveSeat(params: ReserveSeatRepoParams): Promise<RegistrationResponseDTO> {
    return this.runSerialized(async () => {
      const persistedUser = this.users.get(params.userId);
      if (persistedUser && !persistedUser.isActive) {
        throw new UnauthorizedException('Sesión revocada o cuenta inactiva.');
      }

      const rawEvent = this.events.find((e) => e.id === params.eventId) ?? null;
      const snapshot = rawEvent ? this.toSnapshot(rawEvent) : null;
      const attendeeFacultyId = persistedUser ? persistedUser.facultyId : (params.actorFacultyId ?? null);

      assertEventAllowsRegistration(snapshot, params.eventId, params.userId, attendeeFacultyId, params.now);

      let reg = this.registrations.find((r) => r.eventId === params.eventId && r.userId === params.userId);
      if (reg && (reg.status === 'CONFIRMADA' || reg.status === 'ASISTIO')) {
        throw new ConflictException('Ya tienes una inscripción activa para este evento.');
      }

      const hasLimitedCapacity = rawEvent!.maxCapacity !== null;
      if (hasLimitedCapacity) {
        if (rawEvent!.availableCapacity === null || rawEvent!.availableCapacity <= 0) {
          throw new ConflictException('Lo sentimos, los cupos para este evento se encuentran totalmente agotados.');
        }
        rawEvent!.availableCapacity -= 1;
      }

      if (reg) {
        reg.status = 'CONFIRMADA';
        reg.registeredAt = params.now.toISOString();
        reg.cancelledAt = null;
      } else {
        reg = {
          id: `reg-${this.registrations.length + 1}`,
          eventId: params.eventId,
          userId: params.userId,
          status: 'CONFIRMADA',
          registeredAt: params.now.toISOString(),
          cancelledAt: null,
          eventTitle: rawEvent!.title,
          startTime: rawEvent!.startTime.toISOString(),
          endTime: rawEvent!.endTime.toISOString(),
          buildingId: 'BLQ-A',
          specificLocation: 'A-101',
        };
        this.registrations.push(reg);
      }

      return reg;
    });
  }

  async cancelRegistration(params: CancelRegistrationRepoParams): Promise<CancelRegistrationOutcome> {
    return this.runSerialized(async () => {
      const persistedUser = this.users.get(params.userId);
      if (persistedUser && !persistedUser.isActive) {
        throw new UnauthorizedException('Sesión revocada o cuenta inactiva.');
      }

      const rawEvent = this.events.find((e) => e.id === params.eventId) ?? null;
      const snapshot = rawEvent ? this.toSnapshot(rawEvent) : null;
      assertEventExistsForCancellation(snapshot, params.eventId, params.userId);

      const reg = this.registrations.find((r) => r.eventId === params.eventId && r.userId === params.userId);
      assertCancellationAllowed(reg?.status ?? null, rawEvent!.startTime, params.now);

      reg!.status = 'CANCELADA';
      reg!.cancelledAt = params.now.toISOString();

      const canReleaseSeat =
        rawEvent!.maxCapacity !== null &&
        rawEvent!.availableCapacity !== null &&
        (rawEvent!.status === 'PUBLICADO' || rawEvent!.status === 'PENDIENTE_APROBACION');

      if (canReleaseSeat) {
        rawEvent!.availableCapacity = Math.min(rawEvent!.maxCapacity!, rawEvent!.availableCapacity! + 1);
      }

      return {
        eventTitle: rawEvent!.title,
        releasedSeat: canReleaseSeat,
      };
    });
  }

  async findUserItinerary(userId: string, status?: string): Promise<RegistrationResponseDTO[]> {
    let result = this.registrations.filter((r) => r.userId === userId);
    if (status) {
      result = result.filter((r) => r.status === status);
    }
    return result;
  }

  public exportAudits: Array<{
    eventId: string;
    actorId: string;
    totalAttendees: number;
    ipAddress: string;
  }> = [];

  async findAttendeesByEvent(eventId: string): Promise<{
    event: { id: string; title: string; organizerId: string };
    attendees: AttendeeItemDTO[];
  } | null> {
    const event = this.events.find((e) => e.id === eventId);
    if (!event) return null;

    const list = (this.attendeesMap.get(eventId) ?? []).filter(
      (a) => a.status === 'CONFIRMADA' || a.status === 'ASISTIO',
    );
    return {
      event: { id: event.id, title: event.title, organizerId: event.organizerId },
      attendees: list,
    };
  }

  async recordAttendeesExportAudit(params: {
    eventId: string;
    actorId: string;
    totalAttendees: number;
    ipAddress: string;
  }): Promise<void> {
    this.exportAudits.push(params);
  }

  async addFavorite(eventId: string, userId: string): Promise<void> {
    if (!this.favorites.some((f) => f.eventId === eventId && f.userId === userId)) {
      this.favorites.push({ eventId, userId, createdAt: new Date().toISOString() });
    }
  }

  async removeFavorite(eventId: string, userId: string): Promise<void> {
    const idx = this.favorites.findIndex((f) => f.eventId === eventId && f.userId === userId);
    if (idx !== -1) {
      this.favorites.splice(idx, 1);
    }
  }

  async findUserFavorites(userId: string): Promise<FavoriteItemDTO[]> {
    const userFavs = this.favorites.filter((f) => f.userId === userId);
    return userFavs.map((f) => {
      const e = this.events.find((evt) => evt.id === f.eventId);
      return {
        id: `fav-${f.eventId}`,
        eventId: f.eventId,
        title: e?.title ?? 'Evento',
        category: 'ACADEMICO',
        startTime: e?.startTime.toISOString() ?? new Date().toISOString(),
        endTime: e?.endTime.toISOString() ?? new Date().toISOString(),
        buildingId: 'BLQ-A',
        specificLocation: 'A-101',
        createdAt: f.createdAt,
      };
    });
  }
}

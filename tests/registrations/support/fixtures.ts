import type {
  AttendeeItemDTO,
  FavoriteItemDTO,
  RegistrationResponseDTO,
} from '../../../src/modules/registrations/models/dto/response/registration.response.dto';
import type {
  EventRegistrationDetails,
  IRegistrationRepository,
} from '../../../src/modules/registrations/repositories/registration.repository';

export class InMemoryRegistrationRepository implements IRegistrationRepository {
  events: EventRegistrationDetails[] = [];
  registrations: RegistrationResponseDTO[] = [];
  favorites: { eventId: string; userId: string; createdAt: string }[] = [];
  attendeesMap: Map<string, AttendeeItemDTO[]> = new Map();

  async findEventForRegistration(eventId: string): Promise<EventRegistrationDetails | null> {
    return this.events.find((e) => e.id === eventId) ?? null;
  }

  async findUserRegistration(eventId: string, userId: string): Promise<RegistrationResponseDTO | null> {
    return this.registrations.find((r) => r.eventId === eventId && r.userId === userId) ?? null;
  }

  async reserveSeat(
    eventId: string,
    userId: string,
    hasLimitedCapacity: boolean,
  ): Promise<RegistrationResponseDTO | null> {
    const event = this.events.find((e) => e.id === eventId);
    if (!event) return null;

    if (hasLimitedCapacity && event.availableCapacity !== null && event.availableCapacity <= 0) {
      return null;
    }

    if (hasLimitedCapacity && event.availableCapacity !== null) {
      event.availableCapacity--;
    }

    let reg = this.registrations.find((r) => r.eventId === eventId && r.userId === userId);
    if (reg) {
      reg.status = 'CONFIRMADA';
      reg.registeredAt = new Date().toISOString();
      reg.cancelledAt = null;
    } else {
      reg = {
        id: `reg-${this.registrations.length + 1}`,
        eventId,
        userId,
        status: 'CONFIRMADA',
        registeredAt: new Date().toISOString(),
        cancelledAt: null,
        eventTitle: event.title,
        startTime: event.startTime.toISOString(),
        endTime: event.endTime.toISOString(),
        buildingId: 'BLQ-A',
        specificLocation: 'A-101',
      };
      this.registrations.push(reg);
    }

    return reg;
  }

  async cancelRegistration(eventId: string, userId: string, hasLimitedCapacity: boolean): Promise<void> {
    const reg = this.registrations.find((r) => r.eventId === eventId && r.userId === userId);
    if (!reg || reg.status !== 'CONFIRMADA') {
      return;
    }

    reg.status = 'CANCELADA';
    reg.cancelledAt = new Date().toISOString();

    const event = this.events.find((e) => e.id === eventId);
    if (
      event &&
      hasLimitedCapacity &&
      event.maxCapacity !== null &&
      event.availableCapacity !== null &&
      event.availableCapacity < event.maxCapacity
    ) {
      event.availableCapacity = Math.min(event.maxCapacity, event.availableCapacity + 1);
    }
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

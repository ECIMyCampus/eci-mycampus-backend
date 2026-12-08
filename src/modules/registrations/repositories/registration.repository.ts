import type {
  AttendeeItemDTO,
  FavoriteItemDTO,
  RegistrationResponseDTO,
} from '../models/dto/response/registration.response.dto';

export interface EventRegistrationDetails {
  id: string;
  title: string;
  status: string;
  startTime: Date;
  endTime: Date;
  maxCapacity: number | null;
  availableCapacity: number | null;
  organizerId: string;
}

export interface IRegistrationRepository {
  findEventForRegistration(eventId: string): Promise<EventRegistrationDetails | null>;
  findUserRegistration(eventId: string, userId: string): Promise<RegistrationResponseDTO | null>;
  reserveSeat(eventId: string, userId: string, hasLimitedCapacity: boolean): Promise<RegistrationResponseDTO | null>;
  cancelRegistration(eventId: string, userId: string, hasLimitedCapacity: boolean): Promise<void>;
  findUserItinerary(userId: string, status?: string): Promise<RegistrationResponseDTO[]>;
  findAttendeesByEvent(eventId: string): Promise<{ event: { id: string; title: string; organizerId: string }; attendees: AttendeeItemDTO[] } | null>;
  recordAttendeesExportAudit(params: {
    eventId: string;
    actorId: string;
    totalAttendees: number;
    ipAddress: string;
  }): Promise<void>;
  addFavorite(eventId: string, userId: string): Promise<void>;
  removeFavorite(eventId: string, userId: string): Promise<void>;
  findUserFavorites(userId: string): Promise<FavoriteItemDTO[]>;
}

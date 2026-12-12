import type { TransactionContext } from '../../../shared/application/unit-of-work';
import type {
  AttendeeItemDTO,
  FavoriteItemDTO,
  RegistrationResponseDTO,
} from '../models/dto/response/registration.response.dto';

export interface EventRegistrationDetails {
  id: string;
  title: string;
  status: string;
  accessType: string;
  requiresRegistration: boolean;
  facultyId: string | null;
  startTime: Date;
  endTime: Date;
  maxCapacity: number | null;
  availableCapacity: number | null;
  organizerId: string;
}

export interface ReserveSeatRepoParams {
  eventId: string;
  userId: string;
  actorFacultyId?: string | null;
  now: Date;
}

export interface ReserveSeatOutcome {
  registration: RegistrationResponseDTO;
  cycleCount: number;
}

export interface CancelRegistrationRepoParams {
  eventId: string;
  userId: string;
  now: Date;
}

export interface CancelRegistrationOutcome {
  registrationId?: string;
  eventTitle: string;
  releasedSeat: boolean;
  cycleCount?: number;
}

export interface IRegistrationRepository {
  findEventForRegistration(eventId: string): Promise<EventRegistrationDetails | null>;
  findUserRegistration(eventId: string, userId: string): Promise<RegistrationResponseDTO | null>;
  reserveSeat(params: ReserveSeatRepoParams, tx?: TransactionContext): Promise<RegistrationResponseDTO | ReserveSeatOutcome>;
  cancelRegistration(params: CancelRegistrationRepoParams, tx?: TransactionContext): Promise<CancelRegistrationOutcome>;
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

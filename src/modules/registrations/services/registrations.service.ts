import type {
  AttendeesListResponseDTO,
  FavoriteItemDTO,
  RegistrationResponseDTO,
} from '../models/dto/response/registration.response.dto';

export interface IRegistrationsService {
  reserveSeat(eventId: string, userId: string, userEmail?: string): Promise<RegistrationResponseDTO>;
  cancelRegistration(eventId: string, userId: string, userEmail?: string): Promise<void>;
  getUserItinerary(userId: string, status?: string): Promise<RegistrationResponseDTO[]>;
  getAttendees(eventId: string, requesterUserId: string, requesterRole: string): Promise<AttendeesListResponseDTO>;
  exportAttendeesCsv(eventId: string, requesterUserId: string, requesterRole: string): Promise<{ filename: string; csv: string }>;
  addFavorite(eventId: string, userId: string): Promise<void>;
  removeFavorite(eventId: string, userId: string): Promise<void>;
  getUserFavorites(userId: string): Promise<FavoriteItemDTO[]>;
}

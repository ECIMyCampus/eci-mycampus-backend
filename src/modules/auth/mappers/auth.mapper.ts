import type { UserRegistration } from '../models/domain/types';
import { UserProfile, type User } from '../models/domain/user';
import type { RegisterRequestDTO } from '../models/dto/request/auth.request.dto';
import type { UserResponseDTO } from '../models/dto/response/auth.response.dto';

/**
 * Mapper de frontera HTTP (DTO <-> Domain).
 * Lista blanca: solo los campos declarados llegan al dominio; rol y estado los fija el servicio.
 */
export class AuthMapper {
  constructor(private readonly dataConsentVersion = '2026-1') {}

  toRegistration(dto: RegisterRequestDTO): UserRegistration {
    const acceptedAt = new Date();
    const profile = new UserProfile({
      fullName: dto.fullName,
      facultyId: dto.facultyId ?? null,
      academicProgram: dto.academicProgram ?? null,
      semester: dto.semester ?? null,
      interests: dto.interests,
      avatarUrl: null,
      isAuthorizedOrganizer: false,
      habeasDataAcceptedAt: acceptedAt,
      dataConsentVersion: this.dataConsentVersion,
      dataConsentAt: acceptedAt,
    });

    return { email: dto.email, password: dto.password, profile };
  }

  toResponse(user: User): UserResponseDTO {
    if (!user.id) {
      throw new Error('No se puede generar respuesta para un usuario no persistido.');
    }

    return {
      id: user.id,
      email: user.email,
      role: user.role,
      fullName: user.fullName,
      facultyId: user.facultyId,
      academicProgram: user.profile?.academicProgram ?? null,
      semester: user.profile?.semester ?? null,
      interests: user.profile?.interests ?? [],
      avatarUrl: user.profile?.avatarUrl ?? null,
      useMicrosoftPhoto: user.profile?.useMicrosoftPhoto ?? true,
      emailReminders: user.profile?.emailReminders ?? true,
      isAuthorizedOrganizer: user.isAuthorizedOrganizer,
      isEmailVerified: user.isEmailVerified,
      createdAt: (user.createdAt ?? new Date()).toISOString(),
    };
  }
}

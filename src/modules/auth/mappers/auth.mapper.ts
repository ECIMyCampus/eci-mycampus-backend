import type { JwtClaims } from '../../../shared/security/identity';
import type { UserRegistration } from '../models/domain/types';
import { UserProfile, type User } from '../models/domain/user';
import type { RegisterRequestDTO } from '../models/dto/request/auth.request.dto';
import type { RefreshTokenResponseDTO, UserResponseDTO } from '../models/dto/response/auth.response.dto';

/** Builds the canonical JWT payload including persisted affiliation, capabilities, and tokenVersion. */
export function buildJwtClaims(user: User): JwtClaims {
  return {
    id: user.id!,
    email: user.email,
    fullName: user.fullName,
    affiliation: user.affiliation,
    permissions: [...user.capabilities],
    tokenVersion: user.tokenVersion,
    role: user.role,
    facultyId: user.facultyId,
    isAuthorizedOrganizer: user.isAuthorizedOrganizer,
  };
}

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
      affiliation: user.affiliation,
      permissions: [...user.capabilities],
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

  toRefreshResponse(user: User, token: string, refreshToken: string): RefreshTokenResponseDTO {
    return {
      token,
      refreshToken,
      affiliation: user.affiliation,
      permissions: [...user.capabilities],
      role: user.role,
      isAuthorizedOrganizer: user.isAuthorizedOrganizer,
    };
  }
}

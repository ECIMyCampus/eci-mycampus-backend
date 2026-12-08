import { BadRequestException } from '../../../../shared/errors/app.exception';
import {
  computeIsAuthorizedOrganizer,
  mapLegacyRoleToAuthz,
  normalizeCapabilities,
  projectCompatibilityRole,
  type UserAffiliation,
  type UserCapability,
  type UserRole,
} from '../../../../shared/security/identity';

export const MIN_SEMESTER = 1;
export const MAX_SEMESTER = 14;

export interface UserProfileProps {
  userId?: string;
  fullName: string;
  facultyId: string | null;
  academicProgram: string | null;
  semester?: number | null;
  interests: string[];
  avatarUrl: string | null;
  useMicrosoftPhoto?: boolean;
  emailReminders?: boolean;
  isAuthorizedOrganizer?: boolean;
  habeasDataAcceptedAt: Date;
  dataConsentVersion?: string | null;
  dataConsentAt?: Date | null;
}

export class UserProfile {
  readonly userId?: string;
  readonly fullName: string;
  readonly facultyId: string | null;
  readonly academicProgram: string | null;
  readonly semester: number | null;
  readonly interests: string[];
  readonly avatarUrl: string | null;
  readonly useMicrosoftPhoto: boolean;
  readonly emailReminders: boolean;
  readonly isAuthorizedOrganizer: boolean;
  readonly habeasDataAcceptedAt: Date;
  readonly dataConsentVersion: string | null;
  readonly dataConsentAt: Date | null;

  constructor(props: UserProfileProps) {
    if (
      props.semester !== undefined &&
      props.semester !== null &&
      (!Number.isInteger(props.semester) || props.semester < MIN_SEMESTER || props.semester > MAX_SEMESTER)
    ) {
      throw new BadRequestException('El semestre debe ser un número entero entre 1 y 14.');
    }

    this.userId = props.userId;
    this.fullName = props.fullName;
    this.facultyId = props.facultyId;
    this.academicProgram = props.academicProgram;
    this.semester = props.semester ?? null;
    this.interests = [...props.interests];
    this.avatarUrl = props.avatarUrl;
    this.useMicrosoftPhoto = props.useMicrosoftPhoto ?? true;
    this.emailReminders = props.emailReminders ?? true;
    this.isAuthorizedOrganizer = props.isAuthorizedOrganizer ?? false;
    this.habeasDataAcceptedAt = props.habeasDataAcceptedAt;
    this.dataConsentVersion = props.dataConsentVersion ?? null;
    this.dataConsentAt = props.dataConsentAt ?? null;
  }
}

export interface UserProps {
  id?: string;
  email: string;
  passwordHash?: string | null;
  microsoftOid?: string | null;
  microsoftTenantId?: string | null;
  lastLoginAt?: Date | null;
  affiliation?: UserAffiliation;
  capabilities?: readonly UserCapability[];
  tokenVersion?: number;
  role?: UserRole;
  isActive: boolean;
  isEmailVerified: boolean;
  failedLoginAttempts?: number;
  lockedUntil?: Date | null;
  passwordResetToken?: string | null;
  passwordResetExpiresAt?: Date | null;
  emailVerificationToken?: string | null;
  emailVerificationExpiresAt?: Date | null;
  profile?: UserProfile | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export class User {
  readonly id?: string;
  readonly email: string;
  readonly passwordHash: string | null;
  readonly microsoftOid: string | null;
  readonly microsoftTenantId: string | null;
  readonly lastLoginAt: Date | null;
  readonly affiliation: UserAffiliation;
  readonly capabilities: UserCapability[];
  readonly tokenVersion: number;
  readonly role: UserRole;
  readonly isActive: boolean;
  readonly isEmailVerified: boolean;
  readonly failedLoginAttempts: number;
  readonly lockedUntil: Date | null;
  readonly passwordResetToken: string | null;
  readonly passwordResetExpiresAt: Date | null;
  readonly emailVerificationToken: string | null;
  readonly emailVerificationExpiresAt: Date | null;
  readonly profile: UserProfile | null;
  readonly createdAt?: Date;
  readonly updatedAt?: Date;

  constructor(props: UserProps) {
    this.id = props.id;
    this.email = props.email.toLowerCase();
    this.passwordHash = props.passwordHash ?? null;
    this.microsoftOid = props.microsoftOid ?? null;
    this.microsoftTenantId = props.microsoftTenantId ?? null;
    this.lastLoginAt = props.lastLoginAt ?? null;

    const legacyFallback =
      props.affiliation === undefined && props.capabilities === undefined && props.role !== undefined
        ? mapLegacyRoleToAuthz(
            props.role,
            this.email,
            props.profile?.isAuthorizedOrganizer ?? false,
            props.isEmailVerified,
          )
        : undefined;

    this.affiliation = props.affiliation ?? legacyFallback?.affiliation ?? 'ESTUDIANTE';
    this.capabilities = normalizeCapabilities(props.capabilities ?? legacyFallback?.capabilities ?? []);
    this.tokenVersion = props.tokenVersion ?? 0;
    this.role = projectCompatibilityRole(this.affiliation, this.capabilities);
    this.isActive = props.isActive;
    this.isEmailVerified = props.isEmailVerified;
    this.failedLoginAttempts = props.failedLoginAttempts ?? 0;
    this.lockedUntil = props.lockedUntil ?? null;
    this.passwordResetToken = props.passwordResetToken ?? null;
    this.passwordResetExpiresAt = props.passwordResetExpiresAt ?? null;
    this.emailVerificationToken = props.emailVerificationToken ?? null;
    this.emailVerificationExpiresAt = props.emailVerificationExpiresAt ?? null;
    this.profile = props.profile ?? null;
    this.createdAt = props.createdAt;
    this.updatedAt = props.updatedAt;
  }

  get fullName(): string {
    return this.profile?.fullName ?? '';
  }

  get facultyId(): string | null {
    return this.profile?.facultyId ?? null;
  }

  /**
   * Read-only compatibility flag indicating direct publishing privilege (`PUBLICADOR || APROBADOR`).
   * Never equates APROBADOR or ADMINISTRADOR with event ownership (`event.organizerId`).
   */
  get isAuthorizedOrganizer(): boolean {
    return computeIsAuthorizedOrganizer(this.capabilities);
  }

  hasCapability(capability: UserCapability): boolean {
    return this.capabilities.includes(capability);
  }

  hasLocalPassword(): boolean {
    return typeof this.passwordHash === 'string' && this.passwordHash.length > 0;
  }

  isLocked(now: Date = new Date()): boolean {
    return !!this.lockedUntil && this.lockedUntil > now;
  }

  canPerformCriticalActions(): boolean {
    return this.isActive && this.isEmailVerified;
  }
}

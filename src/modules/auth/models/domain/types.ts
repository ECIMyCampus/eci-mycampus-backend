import type { UserAffiliation, UserCapability, UserRole } from './enums';
import type { UserProfile } from './user';

export interface IPasswordHasher {
  hash(password: string): Promise<string>;
  verify(hash: string, plain: string): Promise<boolean>;
}

/** New user registration input prior to password hashing. */
export interface UserRegistration {
  email: string;
  password: string;
  profile: UserProfile;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  affiliation: UserAffiliation;
  permissions: UserCapability[];
  role: UserRole;
  fullName: string;
  facultyId: string | null;
  isAuthorizedOrganizer: boolean;
}

export interface AuditLogEntry {
  actorId: string | null;
  action: string;
  targetEntity: string;
  targetId: string;
  payload?: Record<string, unknown>;
  ipAddress: string;
}

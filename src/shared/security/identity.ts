import { z } from 'zod';
import { ForbiddenException } from '../errors/app.exception';

export const STUDENT_EMAIL_DOMAIN = 'mail.escuelaing.edu.co';
export const STAFF_EMAIL_DOMAIN = 'escuelaing.edu.co';

export const USER_AFFILIATIONS = ['ESTUDIANTE', 'PERSONAL'] as const;
export type UserAffiliation = (typeof USER_AFFILIATIONS)[number];

export const USER_CAPABILITIES = ['PUBLICADOR', 'APROBADOR', 'ADMINISTRADOR'] as const;
export type UserCapability = (typeof USER_CAPABILITIES)[number];

/** Capabilities assigned on initial empty-database bootstrap per SRS MC-ADM-RF-02 / D-29. */
export const BOOTSTRAP_ADMIN_CAPABILITIES: readonly UserCapability[] = [
  'ADMINISTRADOR',
  'APROBADOR',
  'PUBLICADOR',
];

export const USER_ROLES = ['INVITADO', 'ESTUDIANTE', 'DOCENTE', 'ENTRENADOR', 'MODERADOR', 'ADMIN'] as const;
export type UserRole = (typeof USER_ROLES)[number];

function hasWhitespaceOrControlChars(value: string): boolean {
  if (/\s/.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts the exact institutional domain without allowing subdomains, partial matches,
 * multiple `@` separators, or spoofing suffixes such as `@mail.escuelaing.edu.co.evil.com`.
 */
export function extractInstitutionalEmailDomain(
  email: string,
): typeof STUDENT_EMAIL_DOMAIN | typeof STAFF_EMAIL_DOMAIN | null {
  if (typeof email !== 'string') return null;
  const trimmed = email.trim().toLowerCase();
  if (trimmed.length === 0 || hasWhitespaceOrControlChars(trimmed)) return null;

  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf('@')) return null;

  const localPart = trimmed.slice(0, atIndex);
  const domainPart = trimmed.slice(atIndex + 1);
  if (!localPart || localPart.startsWith('.') || localPart.endsWith('.') || localPart.includes('..')) {
    return null;
  }

  if (domainPart === STUDENT_EMAIL_DOMAIN) return STUDENT_EMAIL_DOMAIN;
  if (domainPart === STAFF_EMAIL_DOMAIN) return STAFF_EMAIL_DOMAIN;
  return null;
}

export function isInstitutionalEmail(email: string): boolean {
  return extractInstitutionalEmailDomain(email) !== null;
}

/**
 * Derives base institutional affiliation strictly from a verified institutional email.
 * Never derives affiliation from unverified addresses.
 */
export function deriveAffiliationFromVerifiedEmail(email: string, isEmailVerified: boolean): UserAffiliation | null {
  if (!isEmailVerified) return null;
  const domain = extractInstitutionalEmailDomain(email);
  if (domain === STUDENT_EMAIL_DOMAIN) return 'ESTUDIANTE';
  if (domain === STAFF_EMAIL_DOMAIN) return 'PERSONAL';
  return null;
}

/**
 * Resolves stored account affiliation safely: verified emails map by exact institutional
 * domain, while unverified accounts stay at the unprivileged `ESTUDIANTE` base affiliation.
 */
export function resolveAccountAffiliation(email: string, isEmailVerified: boolean): UserAffiliation {
  return deriveAffiliationFromVerifiedEmail(email, isEmailVerified) ?? 'ESTUDIANTE';
}

export function normalizeCapabilities(capabilities: readonly UserCapability[]): UserCapability[] {
  const present = new Set(capabilities);
  return USER_CAPABILITIES.filter((cap) => present.has(cap));
}

export function computeIsAuthorizedOrganizer(permissions: readonly UserCapability[]): boolean {
  return permissions.includes('PUBLICADOR') || permissions.includes('APROBADOR');
}

/**
 * Deterministic read-only role projection for frozen frontend compatibility.
 * Precedence: ADMINISTRADOR > APROBADOR > PUBLICADOR > affiliation base (`PERSONAL` -> `DOCENTE`, `ESTUDIANTE` -> `ESTUDIANTE`).
 */
export function projectCompatibilityRole(
  affiliation: UserAffiliation,
  permissions: readonly UserCapability[],
): UserRole {
  if (permissions.includes('ADMINISTRADOR')) return 'ADMIN';
  if (permissions.includes('APROBADOR')) return 'MODERADOR';
  if (permissions.includes('PUBLICADOR')) return 'DOCENTE';
  return affiliation === 'PERSONAL' ? 'DOCENTE' : 'ESTUDIANTE';
}

/**
 * Deterministic PA-11 transition mapping from legacy roles to affiliation and capabilities.
 */
export function mapLegacyRoleToAuthz(
  role: UserRole,
  email?: string,
  isAuthorizedOrganizer = false,
  isEmailVerified = true,
): { affiliation: UserAffiliation; capabilities: UserCapability[] } {
  let affiliation: UserAffiliation = 'ESTUDIANTE';
  if (isEmailVerified) {
    const verifiedDomain = email ? extractInstitutionalEmailDomain(email) : null;
    if (verifiedDomain === STAFF_EMAIL_DOMAIN) {
      affiliation = 'PERSONAL';
    } else if (role === 'ENTRENADOR' || role === 'ADMIN') {
      affiliation = 'PERSONAL';
    } else if (role === 'DOCENTE' && !email) {
      affiliation = 'PERSONAL';
    }
  }

  const caps = new Set<UserCapability>();
  if (role === 'ENTRENADOR' || role === 'ADMIN' || isAuthorizedOrganizer) {
    caps.add('PUBLICADOR');
  }
  if (role === 'MODERADOR' || role === 'ADMIN') {
    caps.add('APROBADOR');
  }
  if (role === 'ADMIN') {
    caps.add('ADMINISTRADOR');
  }

  return {
    affiliation,
    capabilities: normalizeCapabilities([...caps]),
  };
}

/**
 * JWT payload contract: signed by the `auth` module and verified by `auth.guard`.
 * Represents the sole identity contract shared across bounded contexts.
 */
export const JwtClaimsSchema = z
  .object({
    id: z.string().min(1),
    email: z.string().email().nullish(),
    fullName: z.string().nullish(),
    affiliation: z.enum(USER_AFFILIATIONS).optional(),
    permissions: z.array(z.enum(USER_CAPABILITIES)).optional(),
    tokenVersion: z.number().int().nonnegative().optional(),
    role: z.enum(USER_ROLES).optional(),
    facultyId: z.string().nullish(),
    isAuthorizedOrganizer: z.boolean().nullish(),
  })
  .refine((claims) => claims.affiliation !== undefined || claims.role !== undefined, {
    message: 'El token debe incluir affiliation o role.',
  });

export type JwtClaims = z.infer<typeof JwtClaimsSchema>;

export interface ActorSessionState {
  id: string;
  isActive: boolean;
  tokenVersion: number;
  affiliation: UserAffiliation;
  permissions: UserCapability[];
}

export type ActorSessionVerifier = (userId: string) => Promise<ActorSessionState | null>;

/** Authenticated user as modeled by the domain (decoupled from raw JWT claims). */
export interface Actor {
  id: string;
  email: string | null;
  fullName: string | null;
  affiliation: UserAffiliation;
  permissions: UserCapability[];
  tokenVersion: number;
  role: UserRole;
  facultyId: string | null;
  isAuthorizedOrganizer: boolean;
}

export function hasCapability(
  actor: Pick<Actor, 'permissions'>,
  ...capabilities: readonly UserCapability[]
): boolean {
  return capabilities.some((capability) => actor.permissions.includes(capability));
}

export type AuthorizedActor = Pick<Actor, 'id' | 'permissions'>;

export const ADMIN_ONLY_FORBIDDEN_MESSAGE = 'Solo los administradores pueden hacer esto.';

function assertAuthorizedActorShape(actor: unknown, message: string): asserts actor is AuthorizedActor {
  if (
    typeof actor !== 'object' ||
    actor === null ||
    typeof (actor as { id?: unknown }).id !== 'string' ||
    (actor as { id: string }).id.trim().length === 0 ||
    !Array.isArray((actor as { permissions?: unknown }).permissions)
  ) {
    throw new ForbiddenException(message, 'ACCESS_DENIED');
  }
}

/** Throws 403 Forbidden (`ACCESS_DENIED`) unless the actor is valid and carries at least one required capability. */
export function assertHasCapability(
  actor: AuthorizedActor,
  message: string,
  ...capabilities: readonly UserCapability[]
): void {
  assertAuthorizedActorShape(actor, message);
  if (!hasCapability(actor, ...capabilities)) {
    throw new ForbiddenException(message, 'ACCESS_DENIED');
  }
}

/** Validates an administrative actor and returns its identifier while strictly enforcing `ADMINISTRADOR`. */
export function resolveAdminActorId(actor: AuthorizedActor): string {
  assertHasCapability(actor, ADMIN_ONLY_FORBIDDEN_MESSAGE, 'ADMINISTRADOR');
  return actor.id;
}

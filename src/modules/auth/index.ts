/** Única API pública del módulo auth. */
export { createActorSessionVerifier, createAuthModule } from './module';
export { buildJwtClaims } from './mappers/auth.mapper';
export { User, UserProfile } from './models/domain/user';
export {
  BOOTSTRAP_ADMIN_CAPABILITIES,
  USER_AFFILIATIONS,
  USER_CAPABILITIES,
  USER_ROLES,
  type UserAffiliation,
  type UserCapability,
  type UserRole,
} from './models/domain/enums';
export type { IUserRepository } from './repositories/user.repository';
export { Argon2PasswordHasher } from './adapters/impl/argon2-password-hasher';

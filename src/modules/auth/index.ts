/** Single public entrypoint of the `auth` module. */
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
export type { IAuthTokenCleanupRepository } from './repositories/auth-token-cleanup.repository';
export { PrismaAuthTokenCleanupRepository } from './repositories/prisma/prisma-auth-token-cleanup.repository';
export {
  AuthTokenCleanupService,
  DEFAULT_TOKEN_CLEANUP_BATCH_SIZE,
  DEFAULT_TOKEN_CLEANUP_MAX_BATCHES_PER_TICK,
  type AuthTokenCleanupRunContext,
  type AuthTokenCleanupServiceOptions,
  type AuthTokenCleanupSummary,
} from './services/impl/auth-token-cleanup.service';

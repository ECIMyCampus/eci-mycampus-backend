/** Única API pública del módulo auth. */
export { createAuthModule } from './module';
export { User, UserProfile } from './models/domain/user';
export { type UserRole, USER_ROLES } from './models/domain/enums';
export type { IUserRepository } from './repositories/user.repository';
export { Argon2PasswordHasher } from './adapters/impl/argon2-password-hasher';

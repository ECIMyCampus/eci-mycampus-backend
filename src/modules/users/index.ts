/** Única API pública del módulo users. */
export {
  adminPermissionsHttpModule,
  createAdminPermissionsModule,
  createUsersModule,
  usersHttpModule,
} from './module';
export type { IUsersService, UsersActorRef, UsersAdminActor } from './services/users.service';
export { UsersServiceImpl } from './services/impl/users.service.impl';
export type { IUserProfileRepository } from './repositories/user-profile.repository';

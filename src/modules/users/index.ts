/** Single public entrypoint of the `users` module. */
export {
  adminPermissionsHttpModule,
  createAdminPermissionsModule,
  createUsersModule,
  createUsersService,
  usersHttpModule,
} from './module';
export type {
  IUsersService,
  MediaBlobCleanupSummary,
  ReconcileMediaCleanupsOptions,
  UploadProfilePhotoInput,
  UsersAdminActor,
} from './services/users.service';
export { UsersServiceImpl } from './services/impl/users.service.impl';
export type { IUserProfileRepository } from './repositories/user-profile.repository';

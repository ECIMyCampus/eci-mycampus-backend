import type { PrismaClient } from '@prisma/client';
import type { INotificationUserLifecyclePort } from '../../shared/application/outbox';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { createPrismaUnitOfWork } from '../../shared/persistence/prisma-transaction';
import { createPrismaTransactionalOutboxWriter } from '../../shared/persistence/prisma-transactional-outbox-writer';
import type { AppLogger } from '../../shared/utils/logger';
import { Argon2PasswordHasher } from '../auth';
import { AdminArcoController } from './controllers/admin-arco.controller';
import { AdminPermissionsController } from './controllers/admin-permissions.controller';
import { AdminUsersController } from './controllers/admin-users.controller';
import { UsersController } from './controllers/users.controller';
import { PrismaUserProfileRepository } from './repositories/prisma/prisma-user-profile.repository';
import { adminArcoRoutes } from './routes/admin-arco.routes';
import { adminPermissionsRoutes } from './routes/admin-permissions.routes';
import { usersRoutes } from './routes/users.routes';
import type { IUsersService } from './services/users.service';
import { UsersServiceImpl, type UsersServiceOptions } from './services/impl/users.service.impl';

const ERROR_MESSAGES: ErrorMessages = {
  validation: 'La solicitud contiene datos de usuario inválidos.',
  serialization: 'Ocurrió un error inesperado al procesar el usuario.',
  uniqueConflict: 'El recurso de usuario ya existe o entra en conflicto.',
  recordNotFound: 'El usuario solicitado no existe.',
};

export interface UsersHttpDependencies {
  usersService: IUsersService;
}

export function usersHttpModule({ usersService }: UsersHttpDependencies): AppModule {
  const usersController = new UsersController(usersService);
  const adminController = new AdminUsersController(usersService);
  return {
    prefix: '/api/v1/users',
    routes: usersRoutes(usersController, adminController),
    errorMessages: ERROR_MESSAGES,
  };
}

export function adminPermissionsHttpModule({ usersService }: UsersHttpDependencies): AppModule {
  const permissionsController = new AdminPermissionsController(usersService);
  const arcoController = new AdminArcoController(usersService);
  const registerPermissions = adminPermissionsRoutes(permissionsController);
  const registerArco = adminArcoRoutes(arcoController);
  return {
    prefix: '/api/v1/admin/users',
    routes: async (fastify) => {
      await registerPermissions(fastify);
      await registerArco(fastify);
    },
    errorMessages: ERROR_MESSAGES,
  };
}

function isNotificationLifecyclePort(candidate: unknown): candidate is INotificationUserLifecyclePort {
  if (!candidate || typeof candidate !== 'object') return false;
  const port = candidate as Partial<INotificationUserLifecyclePort>;
  return (
    typeof port.scrubAndDeleteUserNotificationsInTx === 'function' &&
    typeof port.findUserNotificationsForExport === 'function'
  );
}

function resolveUsersServiceOptions(
  prisma: PrismaClient,
  options: UsersServiceOptions,
): UsersServiceOptions {
  const hasPrismaTx = typeof (prisma as Partial<PrismaClient>)?.$transaction === 'function';
  const unitOfWork = options.unitOfWork ?? (hasPrismaTx ? createPrismaUnitOfWork(prisma) : undefined);

  const compatibleProvidedLifecycle = isNotificationLifecyclePort(options.outboxWriter)
    ? options.outboxWriter
    : undefined;
  const needsDefaultWriter =
    hasPrismaTx &&
    (!options.outboxWriter || (!options.notificationLifecyclePort && !compatibleProvidedLifecycle));
  const defaultWriter = needsDefaultWriter ? createPrismaTransactionalOutboxWriter(prisma) : undefined;

  return {
    ...options,
    unitOfWork,
    outboxWriter: options.outboxWriter ?? defaultWriter,
    notificationLifecyclePort: options.notificationLifecyclePort ?? compatibleProvidedLifecycle ?? defaultWriter,
  };
}

export function createUsersModule(
  prisma: PrismaClient,
  logger: AppLogger,
  options: UsersServiceOptions = {},
): AppModule {
  const repository = new PrismaUserProfileRepository(prisma);
  const hasher = new Argon2PasswordHasher();
  const service = new UsersServiceImpl(repository, hasher, logger, resolveUsersServiceOptions(prisma, options));
  return usersHttpModule({ usersService: service });
}

export function createAdminPermissionsModule(
  prisma: PrismaClient,
  logger: AppLogger,
  options: UsersServiceOptions = {},
): AppModule {
  const repository = new PrismaUserProfileRepository(prisma);
  const hasher = new Argon2PasswordHasher();
  const service = new UsersServiceImpl(repository, hasher, logger, resolveUsersServiceOptions(prisma, options));
  return adminPermissionsHttpModule({ usersService: service });
}

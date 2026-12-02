import type { PrismaClient } from '@prisma/client';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import type { AppLogger } from '../../shared/utils/logger';
import type { INotificationsService } from '../notifications';
import { AuthController } from './controllers/auth.controller';
import { Argon2PasswordHasher } from './adapters/impl/argon2-password-hasher';
import { AuthMapper } from './mappers/auth.mapper';
import { UserEntityMapper } from './mappers/user-entity.mapper';
import { PrismaUserRepository } from './repositories/prisma/prisma-user.repository';
import { PrismaRefreshTokenRepository } from './repositories/prisma/prisma-refresh-token.repository';
import { authRoutes } from './routes/auth.routes';
import type { IAuthService } from './services/auth.service';
import { AuthServiceImpl } from './services/impl/auth.service.impl';
import { AuthValidatorImpl } from './validators/impl/auth.validator.impl';

const ERROR_MESSAGES: ErrorMessages = {
  validation: 'La solicitud contiene datos inválidos.',
  serialization: 'Ocurrió un error inesperado al procesar la respuesta.',
  uniqueConflict: 'El correo electrónico ya se encuentra registrado.',
  recordNotFound: 'El registro solicitado no existe.',
};

export interface AuthHttpDependencies {
  authService: IAuthService;
  authMapper: AuthMapper;
  isProduction?: boolean;
}

/** Publica la API HTTP del módulo a partir de sus dependencias (las pruebas inyectan dobles). */
export function authHttpModule({ authService, authMapper, isProduction = false }: AuthHttpDependencies): AppModule {
  return {
    prefix: '/api/v1/auth',
    routes: authRoutes(new AuthController(authService, authMapper, isProduction)),
    errorMessages: ERROR_MESSAGES,
  };
}

export interface AuthModuleOptions {
  isProduction?: boolean;
  requireEmailVerification?: boolean;
  allowLocalRegistration?: boolean;
  allowLocalLogin?: boolean;
  dataConsentVersion?: string;
  notificationsService?: INotificationsService;
}

/** Conecta el módulo con sus implementaciones reales. */
export function createAuthModule(
  prisma: PrismaClient,
  logger: AppLogger,
  options: AuthModuleOptions = {},
): AppModule {
  const repository = new PrismaUserRepository(prisma, new UserEntityMapper());
  const refreshTokenRepository = new PrismaRefreshTokenRepository(prisma);
  return authHttpModule({
    authService: new AuthServiceImpl(
      repository,
      new AuthValidatorImpl(repository),
      new Argon2PasswordHasher(),
      logger,
      refreshTokenRepository,
      {
        requireEmailVerification: options.requireEmailVerification,
        allowLocalRegistration: options.allowLocalRegistration,
        allowLocalLogin: options.allowLocalLogin,
      },
      options.notificationsService,
    ),
    authMapper: new AuthMapper(options.dataConsentVersion),
    isProduction: options.isProduction ?? false,
  });
}

import type { PrismaClient } from '@prisma/client';
import type { ITransactionalOutboxWriter } from '../../shared/application/outbox';
import type { IUnitOfWork } from '../../shared/application/unit-of-work';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { createPrismaUnitOfWork } from '../../shared/persistence/prisma-transaction';
import type { ActorSessionVerifier } from '../../shared/security/identity';
import type { AppLogger } from '../../shared/utils/logger';
import { PrismaTransactionalOutboxWriter, type INotificationsService } from '../notifications';
import { AuthController } from './controllers/auth.controller';
import { Argon2PasswordHasher } from './adapters/impl/argon2-password-hasher';
import { AuthMapper } from './mappers/auth.mapper';
import { UserEntityMapper } from './mappers/user-entity.mapper';
import { PrismaUserRepository } from './repositories/prisma/prisma-user.repository';
import { PrismaRefreshTokenRepository } from './repositories/prisma/prisma-refresh-token.repository';
import { authRoutes } from './routes/auth.routes';
import { MicrosoftAuthController } from './microsoft/microsoft-auth.controller';
import { microsoftAuthRoutes } from './microsoft/microsoft-auth.routes';
import { MicrosoftAuthService } from './microsoft/microsoft-auth.service';
import { HttpMicrosoftOidcClient } from './microsoft/microsoft-oidc.client';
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
  /** Microsoft sign-in service. When omitted, routes still mount and redirect to `/login?error=servicio`. */
  microsoftService?: MicrosoftAuthService | null;
}

/** Exposes the module HTTP API from injected dependencies (tests supply test doubles). */
export function authHttpModule({
  authService,
  authMapper,
  isProduction = false,
  microsoftService = null,
}: AuthHttpDependencies): AppModule {
  const local = authRoutes(new AuthController(authService, authMapper, isProduction));
  const microsoft = microsoftAuthRoutes(new MicrosoftAuthController(microsoftService, authMapper, isProduction));
  return {
    prefix: '/api/v1/auth',
    routes: async (fastify) => {
      await local(fastify);
      await microsoft(fastify);
    },
    errorMessages: ERROR_MESSAGES,
  };
}

/** Microsoft OAuth/OIDC configuration required by the auth module (built in `config/env`; modules stay decoupled). */
export interface MicrosoftModuleConfig {
  isConfigured: boolean;
  clientId?: string;
  clientSecret?: string;
  allowedTenants: string[];
  redirectUri?: string;
}

export interface AuthModuleOptions {
  isProduction?: boolean;
  requireEmailVerification?: boolean;
  allowLocalRegistration?: boolean;
  allowLocalLogin?: boolean;
  dataConsentVersion?: string;
  notificationsService?: INotificationsService;
  unitOfWork?: IUnitOfWork;
  outboxWriter?: ITransactionalOutboxWriter;
  /** Microsoft Entra ID configuration and initial bootstrap admin emails (when zero active admins exist). */
  microsoft?: {
    config: MicrosoftModuleConfig;
    bootstrapAdminEmails?: string[];
  };
}

/**
 * Creates a fail-closed, persisted actor session verifier backed by PostgreSQL primary-key lookups
 * to enforce immediate active-account and `tokenVersion` checks (CI-08).
 */
export function createActorSessionVerifier(prisma: PrismaClient): ActorSessionVerifier {
  const repository = new PrismaUserRepository(prisma, new UserEntityMapper());
  return (userId: string) => repository.findSessionStateById(userId);
}

/** Wires the `auth` module to its concrete Prisma and infrastructure implementations. */
export function createAuthModule(
  prisma: PrismaClient,
  logger: AppLogger,
  options: AuthModuleOptions = {},
): AppModule {
  const repository = new PrismaUserRepository(prisma, new UserEntityMapper());
  const refreshTokenRepository = new PrismaRefreshTokenRepository(prisma);
  const unitOfWork = options.unitOfWork ?? createPrismaUnitOfWork(prisma);
  const outboxWriter = options.outboxWriter ?? new PrismaTransactionalOutboxWriter(prisma);
  return authHttpModule({
    authService: new AuthServiceImpl(
      repository,
      new AuthValidatorImpl(repository),
      new Argon2PasswordHasher(),
      logger,
      refreshTokenRepository,
      {
        requireEmailVerification: options.requireEmailVerification,
        allowLocalRegistration: options.allowLocalRegistration ?? !options.isProduction,
        allowLocalLogin: options.allowLocalLogin ?? !options.isProduction,
      },
      options.notificationsService,
      unitOfWork,
      outboxWriter,
    ),
    authMapper: new AuthMapper(options.dataConsentVersion),
    isProduction: options.isProduction ?? false,
    microsoftService: buildMicrosoftService(repository, refreshTokenRepository, logger, options),
  });
}

/** Builds the Microsoft auth service only when config is complete; otherwise disables it without failing startup. */
function buildMicrosoftService(
  users: PrismaUserRepository,
  refreshTokens: PrismaRefreshTokenRepository,
  logger: AppLogger,
  options: AuthModuleOptions,
): MicrosoftAuthService | null {
  const microsoft = options.microsoft;
  const config = microsoft?.config;
  if (!microsoft || !config?.isConfigured || !config.clientId || !config.clientSecret || !config.redirectUri) return null;

  return new MicrosoftAuthService(
    new HttpMicrosoftOidcClient({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri: config.redirectUri,
      allowedTenants: config.allowedTenants,
    }),
    users,
    refreshTokens,
    logger,
    {
      allowedTenants: config.allowedTenants,
      bootstrapAdminEmails: microsoft.bootstrapAdminEmails,
      dataConsentVersion: options.dataConsentVersion ?? '',
    },
  );
}

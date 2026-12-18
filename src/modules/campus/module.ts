import type { PrismaClient } from '@prisma/client';
import type { IUnitOfWork } from '../../shared/application/unit-of-work';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { createPrismaUnitOfWork } from '../../shared/persistence/prisma-transaction';
import { AdminCampusController } from './controllers/admin-campus.controller';
import { CampusController } from './controllers/campus.controller';
import { NavigationController } from './controllers/navigation.controller';
import { CampusMapper } from './mappers/campus.mapper';
import { CampusEntityMapper } from './mappers/campus-entity.mapper';
import { PrismaCampusRepository } from './repositories/prisma/prisma-campus.repository';
import { PrismaNavigationRepository } from './repositories/prisma/prisma-navigation.repository';
import { adminCampusSportsRoutes } from './routes/admin-campus-sports.routes';
import { campusRoutes } from './routes/campus.routes';
import { navigationRoutes } from './routes/navigation.routes';
import type { ICampusService } from './services/campus.service';
import { CampusServiceImpl } from './services/impl/campus.service.impl';
import { type INavigationService, NavigationServiceImpl } from './services/navigation.service';

const ERROR_MESSAGES: ErrorMessages = {
  validation: 'La solicitud contiene parámetros inválidos.',
  serialization: 'Ocurrió un error inesperado al procesar la respuesta.',
  uniqueConflict: 'El recurso ya existe con ese código identificador.',
  recordNotFound: 'El registro solicitado no existe.',
};

export interface CampusHttpDependencies {
  campusService: ICampusService;
  campusMapper: CampusMapper;
}

/** Exposes the module HTTP API from injected dependencies (tests supply test doubles). */
export function campusHttpModule({ campusService, campusMapper }: CampusHttpDependencies): AppModule {
  const controller = new CampusController(campusService, campusMapper);
  const adminController = new AdminCampusController(campusService, campusMapper);

  return {
    prefix: '/api/v1/campus',
    routes: campusRoutes(controller, adminController),
    errorMessages: ERROR_MESSAGES,
  };
}

function resolveCampusUnitOfWork(
  prisma: PrismaClient,
  unitOfWork?: IUnitOfWork,
): IUnitOfWork | undefined {
  if (unitOfWork) return unitOfWork;
  return typeof (prisma as Partial<PrismaClient>)?.$transaction === 'function'
    ? createPrismaUnitOfWork(prisma)
    : undefined;
}

/** Wires the `campus` module to its concrete Prisma implementations. */
export function createCampusModule(prisma: PrismaClient, unitOfWork?: IUnitOfWork): AppModule {
  const repository = new PrismaCampusRepository(prisma, new CampusEntityMapper());
  return campusHttpModule({
    campusService: new CampusServiceImpl(repository, resolveCampusUnitOfWork(prisma, unitOfWork)),
    campusMapper: new CampusMapper(),
  });
}

/** Exposes canonical SRS v3.0 `/api/v1/admin/campus/*` administrative endpoints (MC-MAP-RF-05). */
export function adminCampusHttpModule({
  campusService,
  campusMapper,
}: CampusHttpDependencies): AppModule {
  const adminController = new AdminCampusController(campusService, campusMapper);
  return {
    prefix: '/api/v1/admin/campus',
    routes: adminCampusSportsRoutes(adminController),
    errorMessages: ERROR_MESSAGES,
  };
}

/** Wires canonical `/api/v1/admin/campus` endpoints with real Prisma persistence. */
export function createAdminCampusModule(prisma: PrismaClient, unitOfWork?: IUnitOfWork): AppModule {
  const repository = new PrismaCampusRepository(prisma, new CampusEntityMapper());
  return adminCampusHttpModule({
    campusService: new CampusServiceImpl(repository, resolveCampusUnitOfWork(prisma, unitOfWork)),
    campusMapper: new CampusMapper(),
  });
}

const NAVIGATION_ERROR_MESSAGES: ErrorMessages = {
  validation: 'Parámetros de navegación o códigos de bloque inválidos.',
  serialization: 'Error al serializar la ruta de navegación.',
  uniqueConflict: 'Conflicto en la ruta solicitada.',
  recordNotFound: 'Uno de los bloques seleccionados no existe en el campus.',
};

export interface NavigationHttpDependencies {
  navigationService: INavigationService;
}

/** Exposes campus pedestrian navigation HTTP endpoints under Campus bounded context ownership. */
export function navigationHttpModule({ navigationService }: NavigationHttpDependencies): AppModule {
  const controller = new NavigationController(navigationService);

  return {
    prefix: '/api/v1/navigation',
    routes: navigationRoutes(controller),
    errorMessages: NAVIGATION_ERROR_MESSAGES,
  };
}

export function createNavigationModule(prisma: PrismaClient): AppModule {
  const navigationRepository = new PrismaNavigationRepository(prisma);
  return navigationHttpModule({
    navigationService: new NavigationServiceImpl(navigationRepository),
  });
}

import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { NavigationController } from './controllers/navigation.controller';
import { navigationRoutes } from './routes/navigation.routes';
import type { INavigationService } from './services/navigation.service';
import { NavigationServiceImpl } from './services/navigation.service';

const ERROR_MESSAGES: ErrorMessages = {
  validation: 'Parámetros de navegación o códigos de bloque inválidos.',
  serialization: 'Error al serializar la ruta de navegación.',
  uniqueConflict: 'Conflicto en la ruta solicitada.',
  recordNotFound: 'Uno de los bloques seleccionados no existe en el campus.',
};

export interface NavigationHttpDependencies {
  navigationService: INavigationService;
}

export function navigationHttpModule({ navigationService }: NavigationHttpDependencies): AppModule {
  const controller = new NavigationController(navigationService);

  return {
    prefix: '/api/v1/navigation',
    routes: navigationRoutes(controller),
    errorMessages: ERROR_MESSAGES,
  };
}

export function createNavigationModule(): AppModule {
  const service = new NavigationServiceImpl();
  return navigationHttpModule({ navigationService: service });
}

import type { PrismaClient } from '@prisma/client';
import type { ErrorMessages } from '../../shared/errors/error-handler';
import type { AppModule } from '../../shared/http/app-module';
import { AuditController } from './controllers/audit.controller';
import { PrismaAuditRepository } from './repositories/prisma/prisma-audit.repository';
import { auditRoutes } from './routes/audit.routes';
import type { IAuditService } from './services/audit.service';
import { AuditServiceImpl } from './services/impl/audit.service.impl';

const ERROR_MESSAGES: ErrorMessages = {
  validation: 'Parámetros de consulta de auditoría inválidos.',
  serialization: 'Error al serializar registros de auditoría.',
  uniqueConflict: 'Conflicto en auditoría.',
  recordNotFound: 'Registro de auditoría no encontrado.',
};

export interface AuditHttpDependencies {
  auditService: IAuditService;
}

export function auditHttpModule({ auditService }: AuditHttpDependencies): AppModule {
  return {
    prefix: '/api/v1/admin/audit-logs',
    routes: auditRoutes(new AuditController(auditService)),
    errorMessages: ERROR_MESSAGES,
  };
}

export function createAuditModule(prisma: PrismaClient): AppModule {
  const repository = new PrismaAuditRepository(prisma);
  const service = new AuditServiceImpl(repository);
  return auditHttpModule({ auditService: service });
}

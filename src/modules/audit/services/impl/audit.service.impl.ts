import { ADMIN_ONLY_FORBIDDEN_MESSAGE, assertHasCapability } from '../../../../shared/security/identity';
import type { AuditQueryDTO } from '../../models/dto/request/audit.request.dto';
import type { PaginatedAuditLogsResponseDTO } from '../../models/dto/response/audit.response.dto';
import type { IAuditRepository } from '../../repositories/audit.repository';
import type { AuditActor, IAuditService } from '../audit.service';

export class AuditServiceImpl implements IAuditService {
  constructor(private readonly repository: IAuditRepository) {}

  async listLogs(query: AuditQueryDTO, actor?: AuditActor): Promise<PaginatedAuditLogsResponseDTO> {
    if (actor) {
      assertHasCapability(actor, ADMIN_ONLY_FORBIDDEN_MESSAGE, 'ADMINISTRADOR');
    }
    return this.repository.findPaginated(query);
  }
}

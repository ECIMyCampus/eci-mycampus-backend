import type { AuditQueryDTO } from '../../models/dto/request/audit.request.dto';
import type { PaginatedAuditLogsResponseDTO } from '../../models/dto/response/audit.response.dto';
import type { IAuditRepository } from '../../repositories/audit.repository';
import type { IAuditService } from '../audit.service';

export class AuditServiceImpl implements IAuditService {
  constructor(private readonly repository: IAuditRepository) {}

  async listLogs(query: AuditQueryDTO): Promise<PaginatedAuditLogsResponseDTO> {
    return this.repository.findPaginated(query);
  }
}

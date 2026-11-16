import type { AuditQueryDTO } from '../models/dto/request/audit.request.dto';
import type { AuditLogResponseDTO, PaginatedAuditLogsResponseDTO } from '../models/dto/response/audit.response.dto';

export interface IAuditRepository {
  findPaginated(filters: AuditQueryDTO): Promise<PaginatedAuditLogsResponseDTO>;
}

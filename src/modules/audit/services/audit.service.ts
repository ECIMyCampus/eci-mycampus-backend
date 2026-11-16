import type { AuditQueryDTO } from '../models/dto/request/audit.request.dto';
import type { PaginatedAuditLogsResponseDTO } from '../models/dto/response/audit.response.dto';

export interface IAuditService {
  listLogs(query: AuditQueryDTO): Promise<PaginatedAuditLogsResponseDTO>;
}

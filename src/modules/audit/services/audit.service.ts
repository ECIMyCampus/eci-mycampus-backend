import type { AuthorizedActor } from '../../../shared/security/identity';
import type { AuditQueryDTO } from '../models/dto/request/audit.request.dto';
import type { PaginatedAuditLogsResponseDTO } from '../models/dto/response/audit.response.dto';

export type AuditActor = AuthorizedActor;

export interface IAuditService {
  listLogs(query: AuditQueryDTO, actor: AuditActor): Promise<PaginatedAuditLogsResponseDTO>;
}

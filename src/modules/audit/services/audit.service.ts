import type { Actor } from '../../../shared/security/identity';
import type { AuditQueryDTO } from '../models/dto/request/audit.request.dto';
import type { PaginatedAuditLogsResponseDTO } from '../models/dto/response/audit.response.dto';

export type AuditActor = Pick<Actor, 'id' | 'permissions'>;

export interface IAuditService {
  listLogs(query: AuditQueryDTO, actor?: AuditActor): Promise<PaginatedAuditLogsResponseDTO>;
}

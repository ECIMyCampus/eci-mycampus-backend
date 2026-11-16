import type { Prisma, PrismaClient } from '@prisma/client';
import type { AuditQueryDTO } from '../../models/dto/request/audit.request.dto';
import type { PaginatedAuditLogsResponseDTO } from '../../models/dto/response/audit.response.dto';
import type { IAuditRepository } from '../audit.repository';

export class PrismaAuditRepository implements IAuditRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findPaginated(filters: AuditQueryDTO): Promise<PaginatedAuditLogsResponseDTO> {
    const where: Prisma.AuditLogWhereInput = {};

    if (filters.actorId) {
      where.actorId = filters.actorId;
    }
    if (filters.targetEntity) {
      where.targetEntity = filters.targetEntity;
    }
    if (filters.action) {
      where.action = filters.action;
    }
    if (filters.dateFrom || filters.dateTo) {
      where.createdAt = {};
      if (filters.dateFrom) where.createdAt.gte = new Date(filters.dateFrom);
      if (filters.dateTo) where.createdAt.lte = new Date(filters.dateTo);
    }

    const [total, entities] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({
        where,
        skip: (filters.page - 1) * filters.limit,
        take: filters.limit,
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      items: entities.map((e) => ({
        id: e.id,
        actorId: e.actorId,
        action: e.action,
        targetEntity: e.targetEntity,
        targetId: e.targetId,
        payload: (e.payload as Record<string, unknown> | null) ?? null,
        ipAddress: e.ipAddress,
        createdAt: e.createdAt.toISOString(),
      })),
      total,
      page: filters.page,
      limit: filters.limit,
      totalPages: Math.ceil(total / filters.limit) || 1,
    };
  }
}

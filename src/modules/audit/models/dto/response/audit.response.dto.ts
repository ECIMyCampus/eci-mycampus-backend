import { z } from 'zod';

export const AuditLogResponseSchema = z.object({
  id: z.string(),
  actorId: z.string().nullable(),
  action: z.string(),
  targetEntity: z.string(),
  targetId: z.string(),
  payload: z.record(z.string(), z.unknown()).nullable(),
  ipAddress: z.string(),
  createdAt: z.string(),
});

export const PaginatedAuditLogsResponseSchema = z.object({
  items: z.array(AuditLogResponseSchema),
  total: z.number().int(),
  page: z.number().int(),
  limit: z.number().int(),
  totalPages: z.number().int(),
});

export type AuditLogResponseDTO = z.infer<typeof AuditLogResponseSchema>;
export type PaginatedAuditLogsResponseDTO = z.infer<typeof PaginatedAuditLogsResponseSchema>;

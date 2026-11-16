import { z } from 'zod';

export const AuditQuerySchema = z.object({
  actorId: z.string().optional(),
  targetEntity: z.string().optional(),
  action: z.string().optional(),
  dateFrom: z.string().datetime().optional(),
  dateTo: z.string().datetime().optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

export type AuditQueryDTO = z.infer<typeof AuditQuerySchema>;

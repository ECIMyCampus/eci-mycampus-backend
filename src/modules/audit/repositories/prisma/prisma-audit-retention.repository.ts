import { Prisma, type PrismaClient } from '@prisma/client';
import type { IAuditRetentionRepository } from '../audit-retention.repository';

const DEFAULT_PURGE_STATEMENT_TIMEOUT_MS = 10_000;

export class PrismaAuditRetentionRepository implements IAuditRetentionRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async purgeExpiredAuditLogsBatch(cutoff: Date, batchSize: number): Promise<number> {
    const safeLimit = Math.max(1, Math.min(2_000, Math.trunc(batchSize)));

    return this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(DEFAULT_PURGE_STATEMENT_TIMEOUT_MS)}, true)`;

        const deletedCount = await tx.$executeRaw(Prisma.sql`
          WITH target_rows AS (
            SELECT "id"
            FROM "auth_schema"."audit_logs"
            WHERE "created_at" < ${cutoff}
            ORDER BY "created_at" ASC, "id" ASC
            LIMIT ${safeLimit}
          )
          DELETE FROM "auth_schema"."audit_logs" AS a
          USING target_rows AS t
          WHERE a."id" = t."id"
        `);

        return Number(deletedCount);
      },
      { timeout: DEFAULT_PURGE_STATEMENT_TIMEOUT_MS + 2_000 },
    );
  }
}

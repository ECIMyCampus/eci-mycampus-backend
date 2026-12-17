import { Prisma, type PrismaClient } from '@prisma/client';
import type { IAuthTokenCleanupRepository } from '../auth-token-cleanup.repository';

const DEFAULT_TOKEN_CLEANUP_STATEMENT_TIMEOUT_MS = 10_000;

export class PrismaAuthTokenCleanupRepository implements IAuthTokenCleanupRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async deleteExpiredRefreshTokensBatch(now: Date, batchSize: number): Promise<number> {
    const safeLimit = Math.max(1, Math.min(2_000, Math.trunc(batchSize)));

    return this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(DEFAULT_TOKEN_CLEANUP_STATEMENT_TIMEOUT_MS)}, true)`;

        const deletedCount = await tx.$executeRaw(Prisma.sql`
          WITH target_rows AS (
            SELECT "id"
            FROM "auth_schema"."refresh_tokens"
            WHERE "expires_at" <= ${now}
               OR "absolute_expires_at" <= ${now}
            ORDER BY LEAST("expires_at", "absolute_expires_at") ASC, "id" ASC
            LIMIT ${safeLimit}
          )
          DELETE FROM "auth_schema"."refresh_tokens" AS rt
          USING target_rows AS t
          WHERE rt."id" = t."id"
        `);

        return Number(deletedCount);
      },
      { timeout: DEFAULT_TOKEN_CLEANUP_STATEMENT_TIMEOUT_MS + 2_000 },
    );
  }

  async clearExpiredPasswordResetTokensBatch(now: Date, batchSize: number): Promise<number> {
    const safeLimit = Math.max(1, Math.min(2_000, Math.trunc(batchSize)));

    return this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(DEFAULT_TOKEN_CLEANUP_STATEMENT_TIMEOUT_MS)}, true)`;

        const updatedCount = await tx.$executeRaw(Prisma.sql`
          WITH target_rows AS (
            SELECT "id"
            FROM "auth_schema"."users"
            WHERE "password_reset_expires_at" IS NOT NULL
              AND "password_reset_expires_at" <= ${now}
            ORDER BY "password_reset_expires_at" ASC, "id" ASC
            LIMIT ${safeLimit}
            FOR UPDATE SKIP LOCKED
          )
          UPDATE "auth_schema"."users" AS u
          SET "password_reset_token" = NULL,
              "password_reset_expires_at" = NULL
          FROM target_rows AS t
          WHERE u."id" = t."id"
        `);

        return Number(updatedCount);
      },
      { timeout: DEFAULT_TOKEN_CLEANUP_STATEMENT_TIMEOUT_MS + 2_000 },
    );
  }

  async clearExpiredEmailVerificationTokensBatch(now: Date, batchSize: number): Promise<number> {
    const safeLimit = Math.max(1, Math.min(2_000, Math.trunc(batchSize)));

    return this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(DEFAULT_TOKEN_CLEANUP_STATEMENT_TIMEOUT_MS)}, true)`;

        const updatedCount = await tx.$executeRaw(Prisma.sql`
          WITH target_rows AS (
            SELECT "id"
            FROM "auth_schema"."users"
            WHERE "email_verification_expires_at" IS NOT NULL
              AND "email_verification_expires_at" <= ${now}
            ORDER BY "email_verification_expires_at" ASC, "id" ASC
            LIMIT ${safeLimit}
            FOR UPDATE SKIP LOCKED
          )
          UPDATE "auth_schema"."users" AS u
          SET "email_verification_token" = NULL,
              "email_verification_expires_at" = NULL
          FROM target_rows AS t
          WHERE u."id" = t."id"
        `);

        return Number(updatedCount);
      },
      { timeout: DEFAULT_TOKEN_CLEANUP_STATEMENT_TIMEOUT_MS + 2_000 },
    );
  }
}

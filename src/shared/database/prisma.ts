import { PrismaClient } from '@prisma/client';
import type { AppConfig } from '../../config/env';

const DEFAULT_READINESS_TIMEOUT_MS = 3_000;

export function createPrismaClient(config: Pick<AppConfig, 'databaseUrl' | 'nodeEnv'>): PrismaClient {
  return new PrismaClient({
    datasourceUrl: config.databaseUrl,
    log: config.nodeEnv === 'development' ? ['query', 'error', 'warn'] : ['error'],
  });
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Readiness probe aborted');
}

/**
 * Executes the PostgreSQL readiness probe on the shared Prisma pool using a
 * transaction-scoped statement_timeout (safe under PgBouncer transaction pooling)
 * alongside Prisma interactive transaction pool/execution bounds.
 */
export async function checkDatabaseReadiness(
  prisma: Pick<PrismaClient, '$transaction'>,
  timeoutMs = DEFAULT_READINESS_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw abortError(signal);
  }

  const normalizedTimeoutMs = Math.max(1, Math.trunc(timeoutMs));
  await prisma.$transaction(
    async (tx) => {
      if (signal?.aborted) {
        throw abortError(signal);
      }
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(normalizedTimeoutMs)}, true)`;
      await tx.$queryRaw`SELECT 1`;
    },
    { maxWait: normalizedTimeoutMs, timeout: normalizedTimeoutMs },
  );
}

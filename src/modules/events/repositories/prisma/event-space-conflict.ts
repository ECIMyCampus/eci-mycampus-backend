import type { PrismaClient } from '@prisma/client';
import { BusinessRuleException } from '../../../../shared/errors/app.exception';

export type PrismaTransactionClient = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

export interface SpaceOverlapCriteria {
  buildingId: string;
  specificLocation: string;
  startTime: Date;
  endTime: Date;
  excludeEventId?: string;
}

export interface SpaceConflictMatch {
  id: string;
  title: string;
  startTime: Date;
  endTime: Date;
}

export function normalizeEventSpaceLocation(location: string): string {
  return location.trim().toLowerCase();
}

/**
 * Acquires a transaction-scoped row lock (`FOR UPDATE`) on `events_schema.events`
 * for `eventId`. Both report creation and report resolution must acquire this lock
 * before reading or updating `events_schema.event_reports` (fixed lock order, PgBouncer-safe).
 */
export async function lockEventRowTx(
  tx: Pick<PrismaTransactionClient, '$executeRaw'>,
  eventId: string,
): Promise<void> {
  await tx.$executeRaw`
    SELECT 1
    FROM "events_schema"."events"
    WHERE "id" = ${eventId}
    FOR UPDATE
  `;
}

/**
 * Acquires a transaction-scoped advisory lock for a single physical event space
 * `(buildingId, normalized specificLocation)`. Safe under PgBouncer `:6432`
 * transaction pooling because PostgreSQL releases it automatically on commit/rollback.
 */
export async function lockEventSpaceTx(
  tx: Pick<PrismaTransactionClient, '$executeRaw'>,
  buildingId: string,
  specificLocation: string,
): Promise<void> {
  const buildingKey = `event_space_b:${buildingId.trim()}`;
  const locationKey = `event_space_l:${normalizeEventSpaceLocation(specificLocation)}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${buildingKey}), hashtext(${locationKey}))`;
}

/**
 * Checks within the active transaction whether any `PUBLICADO` event overlaps
 * the given physical space and half-open `[startTime, endTime)` interval.
 */
export async function findPublishedSpaceConflictTx(
  tx: Pick<PrismaTransactionClient, 'event'>,
  criteria: SpaceOverlapCriteria,
): Promise<SpaceConflictMatch | null> {
  const normalizedLocation = criteria.specificLocation.trim();
  return tx.event.findFirst({
    where: {
      buildingId: criteria.buildingId,
      specificLocation: { equals: normalizedLocation, mode: 'insensitive' },
      status: 'PUBLICADO',
      startTime: { lt: criteria.endTime },
      endTime: { gt: criteria.startTime },
      ...(criteria.excludeEventId ? { id: { not: criteria.excludeEventId } } : {}),
    },
    orderBy: { startTime: 'asc' },
    select: {
      id: true,
      title: true,
      startTime: true,
      endTime: true,
    },
  });
}

export async function resolveActiveBuildingIdTx(
  tx: Pick<PrismaTransactionClient, 'building'>,
  buildingIdOrCode: string,
): Promise<string> {
  const building = await tx.building.findFirst({
    where: { OR: [{ id: buildingIdOrCode }, { code: buildingIdOrCode }] },
    select: { id: true, isActive: true },
  });
  if (!building || !building.isActive) {
    throw new BusinessRuleException('El edificio seleccionado no está disponible o se encuentra inactivo.');
  }
  return building.id;
}

export async function isBuildingActiveTx(
  tx: Pick<PrismaTransactionClient, 'building'>,
  buildingId: string,
): Promise<boolean> {
  const building = await tx.building.findFirst({
    where: { OR: [{ id: buildingId }, { code: buildingId }] },
    select: { isActive: true },
  });
  return building?.isActive === true;
}

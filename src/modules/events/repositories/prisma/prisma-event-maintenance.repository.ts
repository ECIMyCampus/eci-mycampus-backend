import { Prisma, type PrismaClient } from '@prisma/client';
import type { TransactionContext } from '../../../../shared/application/unit-of-work';
import { unwrapTransactionClient } from '../../../../shared/persistence/prisma-transaction';
import { EventEntityMapper } from '../../mappers/event-entity.mapper';
import { ARCHIVE_AFTER_END_MS } from '../../models/domain/event';
import type {
  ArchiveExpiredEventsResult,
  DueReminderCandidate,
  IEventMaintenanceRepository,
} from '../event-maintenance.repository';

interface RawReminderCandidateRow {
  registrationId: string;
  eventId: string;
  eventTitle: string;
  startTime: Date;
  endTime: Date;
  specificLocation: string;
  modality: string;
  userId: string;
  userEmail: string | null;
  emailReminders: boolean;
  cycleCount: number;
}

const DEFAULT_ARCHIVE_STATEMENT_TIMEOUT_MS = 10_000;

export class PrismaEventMaintenanceRepository implements IEventMaintenanceRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly entityMapper: EventEntityMapper,
  ) {}

  async claimDueReminderCandidatesTx(
    now: Date,
    windowEnd: Date,
    batchSize: number,
    tx: TransactionContext,
  ): Promise<DueReminderCandidate[]> {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(batchSize)));
    const db = unwrapTransactionClient<Prisma.TransactionClient>(tx);

    const rows = await db.$queryRaw<RawReminderCandidateRow[]>(Prisma.sql`
      WITH candidates AS (
        SELECT r."id"
        FROM "events_schema"."event_registrations" r
        INNER JOIN "events_schema"."events" e ON e."id" = r."event_id"
        INNER JOIN "auth_schema"."users" u ON u."id" = r."user_id"
        WHERE r."status" = 'CONFIRMADA'::"events_schema"."RegistrationStatus"
          AND r."reminder_sent_at" IS NULL
          AND e."status" = 'PUBLICADO'::"events_schema"."EventStatus"
          AND e."start_time" > ${now}
          AND e."start_time" <= ${windowEnd}
          AND r."registered_at" <= (e."start_time" - INTERVAL '1 hour')
          AND u."is_active" = true
        ORDER BY e."start_time" ASC, r."id" ASC
        LIMIT ${safeLimit}
        FOR UPDATE OF r SKIP LOCKED
      )
      UPDATE "events_schema"."event_registrations" r
      SET "reminder_sent_at" = ${now}
      FROM candidates c
      INNER JOIN "events_schema"."event_registrations" r_ref ON r_ref."id" = c."id"
      INNER JOIN "events_schema"."events" e ON e."id" = r_ref."event_id"
      INNER JOIN "auth_schema"."users" u ON u."id" = r_ref."user_id"
      LEFT JOIN "auth_schema"."user_profiles" p ON p."user_id" = u."id"
      WHERE r."id" = c."id"
      RETURNING
        r."id" AS "registrationId",
        r."event_id" AS "eventId",
        e."title" AS "eventTitle",
        e."start_time" AS "startTime",
        e."end_time" AS "endTime",
        e."specific_location" AS "specificLocation",
        e."modality"::text AS "modality",
        r."user_id" AS "userId",
        u."email" AS "userEmail",
        COALESCE(p."email_reminders", true) AS "emailReminders",
        r."cycle_count" AS "cycleCount"
    `);

    return rows.map((row) => ({
      registrationId: row.registrationId,
      eventId: row.eventId,
      eventTitle: row.eventTitle,
      startTime: row.startTime,
      endTime: row.endTime,
      specificLocation: row.specificLocation,
      modality: row.modality,
      userId: row.userId,
      userEmail: row.userEmail,
      emailReminders: Boolean(row.emailReminders),
      cycleCount: Number(row.cycleCount),
    }));
  }

  async archiveExpiredPublishedEventsBatch(
    now: Date,
    batchSize: number,
  ): Promise<ArchiveExpiredEventsResult> {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(batchSize)));
    const archiveCutoff = new Date(now.getTime() - ARCHIVE_AFTER_END_MS);

    return this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(DEFAULT_ARCHIVE_STATEMENT_TIMEOUT_MS)}, true)`;

        const candidateIds = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT "id"
          FROM "events_schema"."events"
          WHERE (
              ("status" = 'PUBLICADO'::"events_schema"."EventStatus" AND "end_time" < ${archiveCutoff})
              OR ("status" = 'CANCELADO'::"events_schema"."EventStatus" AND "updated_at" < ${archiveCutoff})
            )
          ORDER BY "end_time" ASC, "id" ASC
          LIMIT ${safeLimit}
          FOR UPDATE SKIP LOCKED
        `);

        if (candidateIds.length === 0) {
          return {
            scannedCount: 0,
            archivedCount: 0,
            archivedEventIds: [],
          };
        }

        const lockedEvents = await tx.event.findMany({
          where: { id: { in: candidateIds.map((row) => row.id) } },
          orderBy: [{ endTime: 'asc' }, { id: 'asc' }],
        });

        const archivedEventIds: string[] = [];
        for (const entity of lockedEvents) {
          const expectedVersion = entity.stateVersion;
          const previousStatus = entity.status;
          const domainEvent = this.entityMapper.toDomain(entity);
          domainEvent.archive(now);

          const updated = await tx.event.updateMany({
            where: {
              id: entity.id,
              status: previousStatus,
              stateVersion: expectedVersion,
            },
            data: {
              status: domainEvent.status,
              isFeatured: domainEvent.isFeatured,
              pendingRescheduleNotice: false,
              stateVersion: { increment: 1 },
            },
          });

          if (updated.count === 1) {
            archivedEventIds.push(entity.id);
          }
        }

        return {
          scannedCount: lockedEvents.length,
          archivedCount: archivedEventIds.length,
          archivedEventIds,
        };
      },
      { timeout: DEFAULT_ARCHIVE_STATEMENT_TIMEOUT_MS + 2_000 },
    );
  }
}

import { Prisma, type PrismaClient } from '@prisma/client';
import type {
  AnalyticsCategoryCount,
  AnalyticsDashboardAggregates,
  AnalyticsDateRange,
  AnalyticsFacultyAttendance,
  IAnalyticsRepository,
} from '../analytics.repository';

interface EventSummaryRow {
  totalPublishedEvents: number;
  averageCapacityOccupancy: number;
}

interface RegistrationSummaryRow {
  totalRegistrations: number;
  totalAttendeesCheckedIn: number;
}

function buildEventDateConditions(range?: AnalyticsDateRange): Prisma.Sql[] {
  const conditions: Prisma.Sql[] = [
    Prisma.sql`e."status" = 'PUBLICADO'::"events_schema"."EventStatus"`,
  ];
  if (range?.from) {
    conditions.push(Prisma.sql`e."start_time" >= ${range.from}`);
  }
  if (range?.to) {
    conditions.push(Prisma.sql`e."start_time" <= ${range.to}`);
  }
  return conditions;
}

export class PrismaAnalyticsRepository implements IAnalyticsRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Computes all analytics indicators directly in PostgreSQL using `GROUP BY` and aggregate
   * `FILTER` clauses so memory stays bounded to `O(categories + faculties)` regardless of
   * event or registration volume (BE-OBS-01 / T6.2).
   *
   * Event summary and registration summary run as separate queries to prevent JOIN fan-out
   * from multiplying event counts or average capacity occupancy.
   */
  async getDashboardAggregates(range?: AnalyticsDateRange): Promise<AnalyticsDashboardAggregates> {
    const eventConditions = buildEventDateConditions(range);
    const eventWhereSql = Prisma.join(eventConditions, ' AND ');
    const facultyJoinConditions = Prisma.join(
      [Prisma.sql`e."faculty_id" = f."id"`, ...eventConditions],
      ' AND ',
    );

    const [eventSummaryRows, registrationSummaryRows, eventsByCategoryRows, attendanceByFacultyRows] =
      await Promise.all([
        this.prisma.$queryRaw<EventSummaryRow[]>(Prisma.sql`
          SELECT
            COUNT(*)::int AS "totalPublishedEvents",
            COALESCE(
              ROUND(
                AVG(
                  ((e."max_capacity" - e."available_capacity")::numeric / e."max_capacity"::numeric) * 100
                ) FILTER (
                  WHERE e."max_capacity" IS NOT NULL
                    AND e."available_capacity" IS NOT NULL
                    AND e."max_capacity" > 0
                ),
                1
              ),
              0
            )::double precision AS "averageCapacityOccupancy"
          FROM "events_schema"."events" e
          WHERE ${eventWhereSql}
        `),
        this.prisma.$queryRaw<RegistrationSummaryRow[]>(Prisma.sql`
          SELECT
            COUNT(r."id")::int AS "totalRegistrations",
            COUNT(r."id") FILTER (
              WHERE r."status" = 'ASISTIO'::"events_schema"."RegistrationStatus"
            )::int AS "totalAttendeesCheckedIn"
          FROM "events_schema"."events" e
          INNER JOIN "events_schema"."event_registrations" r
            ON r."event_id" = e."id"
          WHERE ${eventWhereSql}
        `),
        this.prisma.$queryRaw<AnalyticsCategoryCount[]>(Prisma.sql`
          SELECT
            e."category"::text AS "category",
            COUNT(*)::int AS "count"
          FROM "events_schema"."events" e
          WHERE ${eventWhereSql}
          GROUP BY e."category"
          ORDER BY e."category" ASC
        `),
        this.prisma.$queryRaw<AnalyticsFacultyAttendance[]>(Prisma.sql`
          SELECT
            f."id" AS "facultyId",
            f."name" AS "facultyName",
            COUNT(r."id")::int AS "totalRegistrations",
            COUNT(r."id") FILTER (
              WHERE r."status" = 'ASISTIO'::"events_schema"."RegistrationStatus"
            )::int AS "totalCheckedIn"
          FROM "campus_schema"."faculties" f
          LEFT JOIN "events_schema"."events" e
            ON ${facultyJoinConditions}
          LEFT JOIN "events_schema"."event_registrations" r
            ON r."event_id" = e."id"
          GROUP BY f."id", f."name"
          ORDER BY f."name" ASC
        `),
      ]);

    const eventSummary = eventSummaryRows[0];
    const regSummary = registrationSummaryRows[0];

    return {
      totalPublishedEvents: Number(eventSummary?.totalPublishedEvents ?? 0),
      totalRegistrations: Number(regSummary?.totalRegistrations ?? 0),
      totalAttendeesCheckedIn: Number(regSummary?.totalAttendeesCheckedIn ?? 0),
      averageCapacityOccupancy: Number(eventSummary?.averageCapacityOccupancy ?? 0),
      eventsByCategory: eventsByCategoryRows.map((row) => ({
        category: row.category,
        count: Number(row.count),
      })),
      attendanceByFaculty: attendanceByFacultyRows.map((row) => ({
        facultyId: row.facultyId,
        facultyName: row.facultyName,
        totalRegistrations: Number(row.totalRegistrations),
        totalCheckedIn: Number(row.totalCheckedIn),
      })),
    };
  }
}

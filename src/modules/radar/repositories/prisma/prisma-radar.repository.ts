import { Prisma, type PrismaClient } from '@prisma/client';
import { bogotaDayBounds } from '../../../../shared/utils/date-filter';
import type {
  BuildingMapPinDTO,
  BuildingMapPinEventDTO,
  RadarEventItemDTO,
} from '../../models/dto/response/radar.response.dto';
import type { MapPinsQueryDTO, RadarQueryDTO } from '../../models/dto/request/radar.request.dto';
import type { IRadarRepository } from '../radar.repository';
import type { UserContextForTieBreaker } from '../../services/tie-breaker.service';

interface RadarSearchRow {
  id: string;
  title: string;
  description: string;
  category: RadarEventItemDTO['category'];
  facultyId: string | null;
  organizerId: string;
  organizerName: string;
  buildingId: string;
  buildingName: string | null;
  specificLocation: string;
  startTime: Date;
  endTime: Date;
  status: RadarEventItemDTO['status'];
  accessType: RadarEventItemDTO['accessType'];
  price: string;
  isPublic: boolean;
  requiresRegistration: boolean;
  maxCapacity: number | null;
  availableCapacity: number | null;
  imageUrl: string | null;
  tags: string[];
  modality: RadarEventItemDTO['modality'];
  isFeatured: boolean;
  createdAt: Date;
}

interface MapPinJoinedRow {
  buildingId: string;
  buildingName: string;
  latitude: number | null;
  longitude: number | null;
  eventId: string | null;
  eventTitle: string | null;
  eventCategory: string | null;
  specificLocation: string | null;
  startTime: Date | null;
  endTime: Date | null;
}

interface TemporalMetricsRow {
  activeCount: number;
  upcomingCount: number;
}

function escapeSqlLike(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}

function computeTemporalStatus(startTime: Date, endTime: Date, now: Date): RadarEventItemDTO['temporalStatus'] {
  if (now < startTime) {
    return 'PROXIMO';
  }
  if (now >= startTime && now <= endTime) {
    return 'EN_CURSO';
  }
  return 'FINALIZADO';
}

interface RadarRowInput {
  id: string;
  title: string;
  description: string;
  category: RadarEventItemDTO['category'];
  facultyId: string | null;
  organizerId: string;
  organizerName: string;
  buildingId: string;
  specificLocation: string;
  startTime: Date;
  endTime: Date;
  status: RadarEventItemDTO['status'];
  accessType: RadarEventItemDTO['accessType'];
  price: string | { toFixed(digits: number): string };
  isPublic: boolean;
  requiresRegistration: boolean;
  maxCapacity: number | null;
  availableCapacity: number | null;
  imageUrl: string | null;
  tags: string[];
  modality: string;
  isFeatured: boolean;
  createdAt: Date;
}

function toRadarEventItemDTO(row: RadarRowInput, buildingName: string | undefined, now: Date): RadarEventItemDTO {
  const temporalStatus = computeTemporalStatus(row.startTime, row.endTime, now);
  const price = typeof row.price === 'string' ? Number(row.price).toFixed(2) : row.price.toFixed(2);
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    category: row.category,
    facultyId: row.facultyId,
    organizerId: row.organizerId,
    organizerName: row.organizerName,
    buildingId: row.buildingId,
    buildingName: buildingName ?? row.buildingId,
    specificLocation: row.specificLocation,
    startTime: row.startTime.toISOString(),
    endTime: row.endTime.toISOString(),
    status: row.status,
    accessType: row.accessType,
    price,
    isPublic: row.isPublic,
    requiresRegistration: row.requiresRegistration,
    maxCapacity: row.maxCapacity,
    availableCapacity: row.availableCapacity,
    imageUrl: row.imageUrl,
    tags: row.tags,
    modality: row.modality as RadarEventItemDTO['modality'],
    isFeatured: row.isFeatured,
    temporalStatus,
    isLive: temporalStatus === 'EN_CURSO',
    createdAt: row.createdAt.toISOString(),
  };
}

export class PrismaRadarRepository implements IRadarRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findRadarEvents(query: RadarQueryDTO): Promise<{
    events: RadarEventItemDTO[];
    total: number;
    activeCount: number;
    upcomingCount: number;
  }> {
    const now = new Date();
    const searchTerm = query.search?.trim();

    if (searchTerm) {
      return this.findRadarEventsWithNormalizedSearch(query, searchTerm, now);
    }

    const baseWhere: Prisma.EventWhereInput = {
      status: 'PUBLICADO',
      isPublic: true,
      ...(query.category ? { category: query.category } : {}),
      ...(query.facultyId ? { facultyId: query.facultyId } : {}),
      ...(query.buildingId
        ? { building: { is: { OR: [{ id: query.buildingId }, { code: query.buildingId }] } } }
        : {}),
      ...(query.modality ? { modality: query.modality } : {}),
      ...(query.accessType ? { accessType: query.accessType } : {}),
      ...(query.featuredOnly ? { isFeatured: true } : {}),
      ...(query.isFree !== undefined
        ? query.isFree
          ? { price: 0 }
          : { price: { gt: 0 } }
        : {}),
    };

    if (query.activeOnly) {
      baseWhere.startTime = { lte: now };
      baseWhere.endTime = { gte: now };
    } else {
      if (query.startDate) {
        baseWhere.startTime = { gte: new Date(query.startDate) };
      }
      if (query.endDate) {
        baseWhere.endTime = { lte: new Date(query.endDate) };
      }
    }

    // 3 bounded queries (eliminating full-table building scan + merging active/upcoming counts into 1 pass).
    const [total, rows, metricRows] = await Promise.all([
      this.prisma.event.count({ where: baseWhere }),
      this.prisma.event.findMany({
        where: baseWhere,
        include: {
          building: {
            select: { name: true },
          },
        },
        orderBy: [{ startTime: 'asc' }, { createdAt: 'asc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.$queryRaw<TemporalMetricsRow[]>(Prisma.sql`
        SELECT
          COUNT(*) FILTER (WHERE "start_time" <= ${now} AND "end_time" >= ${now})::int AS "activeCount",
          COUNT(*) FILTER (WHERE "start_time" > ${now})::int AS "upcomingCount"
        FROM "events_schema"."events"
        WHERE "status" = 'PUBLICADO'::"events_schema"."EventStatus"
          AND "is_public" = true
      `),
    ]);

    const events: RadarEventItemDTO[] = rows.map((r) =>
      toRadarEventItemDTO(r, r.building?.name, now),
    );

    return {
      events,
      total,
      activeCount: Number(metricRows[0]?.activeCount ?? 0),
      upcomingCount: Number(metricRows[0]?.upcomingCount ?? 0),
    };
  }

  private async findRadarEventsWithNormalizedSearch(
    query: RadarQueryDTO,
    searchTerm: string,
    now: Date,
  ): Promise<{
    events: RadarEventItemDTO[];
    total: number;
    activeCount: number;
    upcomingCount: number;
  }> {
    const escapedTerm = escapeSqlLike(searchTerm);
    const likePattern = Prisma.sql`('%' || "events_schema"."normalize_search_text"(${escapedTerm}) || '%')`;
    const conditions: Prisma.Sql[] = [
      Prisma.sql`e."status" = 'PUBLICADO'::"events_schema"."EventStatus"`,
      Prisma.sql`e."is_public" = true`,
      Prisma.sql`(
        "events_schema"."normalize_search_text"(e."title") LIKE ${likePattern} ESCAPE '\\'
        OR "events_schema"."normalize_search_text"(e."description") LIKE ${likePattern} ESCAPE '\\'
        OR "events_schema"."normalize_search_text"(e."organizer_name") LIKE ${likePattern} ESCAPE '\\'
        OR "events_schema"."normalize_search_tags"(e."tags") LIKE ${likePattern} ESCAPE '\\'
      )`,
    ];

    if (query.category) {
      conditions.push(Prisma.sql`e."category" = ${query.category}::"events_schema"."EventCategory"`);
    }
    if (query.facultyId) {
      conditions.push(Prisma.sql`e."faculty_id" = ${query.facultyId}`);
    }
    if (query.buildingId) {
      conditions.push(Prisma.sql`(e."building_id" = ${query.buildingId} OR b."code" = ${query.buildingId})`);
    }
    if (query.modality) {
      conditions.push(Prisma.sql`e."modality" = ${query.modality}`);
    }
    if (query.accessType) {
      conditions.push(Prisma.sql`e."access_type" = ${query.accessType}::"events_schema"."AccessType"`);
    }
    if (query.featuredOnly) {
      conditions.push(Prisma.sql`e."is_featured" = true`);
    }
    if (query.isFree !== undefined) {
      conditions.push(query.isFree ? Prisma.sql`e."price" = 0` : Prisma.sql`e."price" > 0`);
    }
    if (query.activeOnly) {
      conditions.push(Prisma.sql`e."start_time" <= ${now} AND e."end_time" >= ${now}`);
    } else {
      if (query.startDate) {
        conditions.push(Prisma.sql`e."start_time" >= ${new Date(query.startDate)}`);
      }
      if (query.endDate) {
        conditions.push(Prisma.sql`e."end_time" <= ${new Date(query.endDate)}`);
      }
    }

    const whereSql = Prisma.join(conditions, ' AND ');
    const offset = (query.page - 1) * query.limit;

    const [countRows, rows, metricRows] = await Promise.all([
      this.prisma.$queryRaw<Array<{ total: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS "total"
        FROM "events_schema"."events" e
        LEFT JOIN "campus_schema"."buildings" b ON b."id" = e."building_id"
        WHERE ${whereSql}
      `),
      this.prisma.$queryRaw<RadarSearchRow[]>(Prisma.sql`
        SELECT
          e."id",
          e."title",
          e."description",
          e."category"::text AS "category",
          e."faculty_id" AS "facultyId",
          e."organizer_id" AS "organizerId",
          e."organizer_name" AS "organizerName",
          e."building_id" AS "buildingId",
          b."name" AS "buildingName",
          e."specific_location" AS "specificLocation",
          e."start_time" AS "startTime",
          e."end_time" AS "endTime",
          e."status"::text AS "status",
          e."access_type"::text AS "accessType",
          e."price"::text AS "price",
          e."is_public" AS "isPublic",
          e."requires_registration" AS "requiresRegistration",
          e."max_capacity" AS "maxCapacity",
          e."available_capacity" AS "availableCapacity",
          e."image_url" AS "imageUrl",
          e."tags",
          e."modality",
          e."is_featured" AS "isFeatured",
          e."created_at" AS "createdAt"
        FROM "events_schema"."events" e
        LEFT JOIN "campus_schema"."buildings" b ON b."id" = e."building_id"
        WHERE ${whereSql}
        ORDER BY e."start_time" ASC, e."created_at" ASC
        LIMIT ${query.limit}
        OFFSET ${offset}
      `),
      this.prisma.$queryRaw<TemporalMetricsRow[]>(Prisma.sql`
        SELECT
          COUNT(*) FILTER (WHERE "start_time" <= ${now} AND "end_time" >= ${now})::int AS "activeCount",
          COUNT(*) FILTER (WHERE "start_time" > ${now})::int AS "upcomingCount"
        FROM "events_schema"."events"
        WHERE "status" = 'PUBLICADO'::"events_schema"."EventStatus"
          AND "is_public" = true
      `),
    ]);

    const total = Number(countRows[0]?.total ?? 0);
    const activeCount = Number(metricRows[0]?.activeCount ?? 0);
    const upcomingCount = Number(metricRows[0]?.upcomingCount ?? 0);

    const events: RadarEventItemDTO[] = rows.map((r) =>
      toRadarEventItemDTO(r, r.buildingName ?? undefined, now),
    );

    return { events, total, activeCount, upcomingCount };
  }

  async findFeaturedEvents(limit = 6): Promise<RadarEventItemDTO[]> {
    const now = new Date();
    // Single joined query (eliminates redundant full-table buildings lookup).
    const rows = await this.prisma.event.findMany({
      where: {
        status: 'PUBLICADO',
        isPublic: true,
        isFeatured: true,
        endTime: { gte: now },
      },
      include: {
        building: {
          select: { name: true },
        },
      },
      orderBy: { startTime: 'asc' },
      take: limit,
    });

    return rows.map((r) => {
      const temporalStatus = now >= r.startTime && now <= r.endTime ? 'EN_CURSO' : 'PROXIMO';
      return {
        id: r.id,
        title: r.title,
        description: r.description,
        category: r.category,
        facultyId: r.facultyId,
        organizerId: r.organizerId,
        organizerName: r.organizerName,
        buildingId: r.buildingId,
        buildingName: r.building?.name ?? r.buildingId,
        specificLocation: r.specificLocation,
        startTime: r.startTime.toISOString(),
        endTime: r.endTime.toISOString(),
        status: r.status,
        accessType: r.accessType,
        price: r.price.toFixed(2),
        isPublic: r.isPublic,
        requiresRegistration: r.requiresRegistration,
        maxCapacity: r.maxCapacity,
        availableCapacity: r.availableCapacity,
        imageUrl: r.imageUrl,
        tags: r.tags,
        modality: r.modality,
        isFeatured: r.isFeatured,
        temporalStatus,
        isLive: temporalStatus === 'EN_CURSO',
        createdAt: r.createdAt.toISOString(),
      };
    });
  }

  private toMapPinEvent(
    r: {
      id: string;
      title: string;
      category: string;
      specificLocation: string;
      startTime: Date;
      endTime: Date;
    },
    now: Date,
  ): BuildingMapPinEventDTO {
    let temporalStatus: 'EN_CURSO' | 'PROXIMO' | 'FINALIZADO';
    if (now < r.startTime) temporalStatus = 'PROXIMO';
    else if (now >= r.startTime && now <= r.endTime) temporalStatus = 'EN_CURSO';
    else temporalStatus = 'FINALIZADO';

    return {
      id: r.id,
      title: r.title,
      category: r.category,
      specificLocation: r.specificLocation,
      startTime: r.startTime.toISOString(),
      endTime: r.endTime.toISOString(),
      temporalStatus,
      isLive: temporalStatus === 'EN_CURSO',
    };
  }

  private toEmptyMapPin(building: {
    id: string;
    name: string;
    latitude?: number | null;
    longitude?: number | null;
  }): BuildingMapPinDTO {
    return {
      buildingId: building.id,
      buildingName: building.name,
      latitude: building.latitude ?? null,
      longitude: building.longitude ?? null,
      totalEvents: 0,
      hasLiveEvents: false,
      events: [],
    };
  }

  async findMapPins(query: MapPinsQueryDTO, includeEvents = false): Promise<BuildingMapPinDTO[]> {
    if (!includeEvents) {
      // Anonymous callers receive only active campus buildings without executing event queries (D-09).
      const buildings = await this.prisma.building.findMany({
        where: { isActive: true },
        select: { id: true, code: true, name: true, latitude: true, longitude: true },
      });
      return buildings.map((building) => this.toEmptyMapPin(building));
    }

    const targetDate = query.date ? new Date(query.date) : new Date();
    // Day boundaries use Colombia time regardless of server timezone.
    const { start: dayStart, end: dayEnd } = bogotaDayBounds(targetDate);
    const now = new Date();

    const categoryCondition = query.category
      ? Prisma.sql`AND e."category" = ${query.category}::"events_schema"."EventCategory"`
      : Prisma.empty;

    // Single joined query (eliminates extra round-trip and fetches only map-pin columns, zero N+1).
    const effectiveDayStart = now >= dayStart && now <= dayEnd ? now : dayStart;

    const rows = await this.prisma.$queryRaw<MapPinJoinedRow[]>(Prisma.sql`
      SELECT
        b."id" AS "buildingId",
        b."name" AS "buildingName",
        b."latitude" AS "latitude",
        b."longitude" AS "longitude",
        e."id" AS "eventId",
        e."title" AS "eventTitle",
        e."category"::text AS "eventCategory",
        e."specific_location" AS "specificLocation",
        e."start_time" AS "startTime",
        e."end_time" AS "endTime"
      FROM "campus_schema"."buildings" b
      INNER JOIN "events_schema"."events" e
        ON e."building_id" = b."id"
      WHERE b."is_active" = true
        AND e."status" = 'PUBLICADO'::"events_schema"."EventStatus"
        AND e."is_public" = true
        AND e."start_time" <= ${dayEnd}
        AND e."end_time" >= ${effectiveDayStart}
        ${categoryCondition}
      ORDER BY b."id" ASC, e."start_time" ASC
    `);

    const pinsByBuilding = new Map<string, BuildingMapPinDTO>();
    for (const row of rows) {
      if (!row.eventId || !row.eventTitle || !row.eventCategory || !row.specificLocation || !row.startTime || !row.endTime) {
        continue;
      }
      let pin = pinsByBuilding.get(row.buildingId);
      if (!pin) {
        pin = {
          buildingId: row.buildingId,
          buildingName: row.buildingName,
          latitude: row.latitude ?? null,
          longitude: row.longitude ?? null,
          totalEvents: 0,
          hasLiveEvents: false,
          events: [],
        };
        pinsByBuilding.set(row.buildingId, pin);
      }
      const mappedEvent = this.toMapPinEvent(
        {
          id: row.eventId,
          title: row.eventTitle,
          category: row.eventCategory,
          specificLocation: row.specificLocation,
          startTime: row.startTime,
          endTime: row.endTime,
        },
        now,
      );
      pin.events.push(mappedEvent);
      pin.totalEvents++;
      if (mappedEvent.isLive) {
        pin.hasLiveEvents = true;
      }
    }

    return [...pinsByBuilding.values()];
  }

  async findBuildingMapPin(buildingId: string, includeEvents = false): Promise<BuildingMapPinDTO | null> {
    if (!includeEvents) {
      // Anonymous callers receive only building metadata without querying event records (D-09).
      const building = await this.prisma.building.findFirst({
        where: {
          isActive: true,
          OR: [{ id: buildingId }, { code: buildingId }],
        },
        select: { id: true, code: true, name: true, latitude: true, longitude: true },
      });
      return building ? this.toEmptyMapPin(building) : null;
    }

    const now = new Date();
    const { start: dayStart } = bogotaDayBounds(now);

    // Single LEFT JOIN query returns building metadata + active/upcoming day events in 1 DB round-trip.
    const rows = await this.prisma.$queryRaw<MapPinJoinedRow[]>(Prisma.sql`
      SELECT
        b."id" AS "buildingId",
        b."name" AS "buildingName",
        b."latitude" AS "latitude",
        b."longitude" AS "longitude",
        e."id" AS "eventId",
        e."title" AS "eventTitle",
        e."category"::text AS "eventCategory",
        e."specific_location" AS "specificLocation",
        e."start_time" AS "startTime",
        e."end_time" AS "endTime"
      FROM "campus_schema"."buildings" b
      LEFT JOIN "events_schema"."events" e
        ON e."building_id" = b."id"
       AND e."status" = 'PUBLICADO'::"events_schema"."EventStatus"
       AND e."is_public" = true
       AND e."end_time" >= ${dayStart}
       AND e."end_time" >= ${now}
      WHERE b."is_active" = true
        AND (b."id" = ${buildingId} OR b."code" = ${buildingId})
      ORDER BY e."start_time" ASC
    `);

    const first = rows[0];
    if (!first) {
      return null;
    }

    const mappedEvents: BuildingMapPinEventDTO[] = [];
    for (const row of rows) {
      if (!row.eventId || !row.eventTitle || !row.eventCategory || !row.specificLocation || !row.startTime || !row.endTime) {
        continue;
      }
      mappedEvents.push(
        this.toMapPinEvent(
          {
            id: row.eventId,
            title: row.eventTitle,
            category: row.eventCategory,
            specificLocation: row.specificLocation,
            startTime: row.startTime,
            endTime: row.endTime,
          },
          now,
        ),
      );
    }

    return {
      buildingId: first.buildingId,
      buildingName: first.buildingName,
      latitude: first.latitude ?? null,
      longitude: first.longitude ?? null,
      totalEvents: mappedEvents.length,
      hasLiveEvents: mappedEvents.some((e) => e.isLive),
      events: mappedEvents,
    };
  }

  async getUserContext(userId: string): Promise<UserContextForTieBreaker | null> {
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { facultyId: true, interests: true },
    });

    if (!profile) return null;

    return {
      userId,
      facultyId: profile.facultyId,
      interests: profile.interests,
    };
  }
}

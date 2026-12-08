import type { Prisma, PrismaClient } from '@prisma/client';
import { bogotaDayBounds } from '../../../../shared/utils/date-filter';
import type {
  BuildingMapPinDTO,
  BuildingMapPinEventDTO,
  RadarEventItemDTO,
} from '../../models/dto/response/radar.response.dto';
import type { MapPinsQueryDTO, RadarQueryDTO } from '../../models/dto/request/radar.request.dto';
import type { IRadarRepository } from '../radar.repository';
import type { UserContextForTieBreaker } from '../../services/tie-breaker.service';

export class PrismaRadarRepository implements IRadarRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findRadarEvents(query: RadarQueryDTO): Promise<{
    events: RadarEventItemDTO[];
    total: number;
    activeCount: number;
    upcomingCount: number;
  }> {
    const now = new Date();

    const baseWhere: Prisma.EventWhereInput = {
      status: 'PUBLICADO',
      isPublic: true,
      ...(query.category ? { category: query.category } : {}),
      ...(query.facultyId ? { facultyId: query.facultyId } : {}),
      ...(query.buildingId ? { buildingId: query.buildingId } : {}),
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

    if (query.search) {
      const term = query.search;
      baseWhere.OR = [
        { title: { contains: term, mode: 'insensitive' } },
        { description: { contains: term, mode: 'insensitive' } },
        { organizerName: { contains: term, mode: 'insensitive' } },
        { tags: { has: term } },
      ];
    }

    // Consultas concurrentes para métricas y resultados
    const [total, rows, buildings, activeCount, upcomingCount] = await Promise.all([
      this.prisma.event.count({ where: baseWhere }),
      this.prisma.event.findMany({
        where: baseWhere,
        orderBy: [{ startTime: 'asc' }, { createdAt: 'asc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.building.findMany({ select: { id: true, code: true, name: true } }),
      this.prisma.event.count({
        where: {
          status: 'PUBLICADO',
          isPublic: true,
          startTime: { lte: now },
          endTime: { gte: now },
        },
      }),
      this.prisma.event.count({
        where: {
          status: 'PUBLICADO',
          isPublic: true,
          startTime: { gt: now },
        },
      }),
    ]);

    const buildingMap = new Map<string, string>();
    for (const b of buildings) {
      buildingMap.set(b.id, b.name);
      buildingMap.set(b.code, b.name);
    }

    const events: RadarEventItemDTO[] = rows.map((r) => {
      let temporalStatus: 'EN_CURSO' | 'PROXIMO' | 'FINALIZADO';
      if (now < r.startTime) {
        temporalStatus = 'PROXIMO';
      } else if (now >= r.startTime && now <= r.endTime) {
        temporalStatus = 'EN_CURSO';
      } else {
        temporalStatus = 'FINALIZADO';
      }

      return {
        id: r.id,
        title: r.title,
        description: r.description,
        category: r.category,
        facultyId: r.facultyId,
        organizerId: r.organizerId,
        organizerName: r.organizerName,
        buildingId: r.buildingId,
        buildingName: buildingMap.get(r.buildingId) ?? r.buildingId,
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

    return { events, total, activeCount, upcomingCount };
  }

  async findFeaturedEvents(limit = 6): Promise<RadarEventItemDTO[]> {
    const now = new Date();
    const rows = await this.prisma.event.findMany({
      where: {
        status: 'PUBLICADO',
        isPublic: true,
        isFeatured: true,
        endTime: { gte: now },
      },
      orderBy: { startTime: 'asc' },
      take: limit,
    });

    const buildings = await this.prisma.building.findMany({ select: { id: true, code: true, name: true } });
    const buildingMap = new Map<string, string>();
    for (const b of buildings) {
      buildingMap.set(b.id, b.name);
      buildingMap.set(b.code, b.name);
    }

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
        buildingName: buildingMap.get(r.buildingId) ?? r.buildingId,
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

  private toEmptyMapPin(building: { id: string; name: string }): BuildingMapPinDTO {
    return {
      buildingId: building.id,
      buildingName: building.name,
      latitude: null,
      longitude: null,
      totalEvents: 0,
      hasLiveEvents: false,
      events: [],
    };
  }

  async findMapPins(query: MapPinsQueryDTO, includeEvents = false): Promise<BuildingMapPinDTO[]> {
    const buildings = await this.prisma.building.findMany({
      where: { isActive: true },
      select: { id: true, code: true, name: true },
    });

    if (!includeEvents) {
      // Anonymous callers receive only campus buildings without querying event records (D-09).
      return buildings.map((building) => this.toEmptyMapPin(building));
    }

    const targetDate = query.date ? new Date(query.date) : new Date();
    // El día es el de Colombia, sin depender de la zona horaria del servidor.
    const { start: dayStart, end: dayEnd } = bogotaDayBounds(targetDate);
    const now = new Date();

    const events = await this.prisma.event.findMany({
      where: {
        status: 'PUBLICADO',
        isPublic: true,
        startTime: { lte: dayEnd },
        endTime: { gte: dayStart },
        ...(query.category ? { category: query.category } : {}),
      },
      orderBy: { startTime: 'asc' },
    });

    const eventsByBuilding = new Map<string, typeof events>();
    for (const evt of events) {
      const list = eventsByBuilding.get(evt.buildingId) ?? [];
      list.push(evt);
      eventsByBuilding.set(evt.buildingId, list);
    }

    const pins: BuildingMapPinDTO[] = [];

    for (const b of buildings) {
      const bEvents = eventsByBuilding.get(b.id) ?? eventsByBuilding.get(b.code) ?? [];
      if (bEvents.length === 0) continue;

      const mappedEvents = bEvents.map((r) => this.toMapPinEvent(r, now));

      pins.push({
        buildingId: b.id,
        buildingName: b.name,
        latitude: null,
        longitude: null,
        totalEvents: mappedEvents.length,
        hasLiveEvents: mappedEvents.some((e) => e.isLive),
        events: mappedEvents,
      });
    }

    return pins;
  }

  async findBuildingMapPin(buildingId: string, includeEvents = false): Promise<BuildingMapPinDTO | null> {
    const building = await this.prisma.building.findFirst({
      where: {
        OR: [{ id: buildingId }, { code: buildingId }],
      },
      select: { id: true, code: true, name: true },
    });

    if (!building) return null;

    if (!includeEvents) {
      // Anonymous callers receive only building metadata without querying event records (D-09).
      return this.toEmptyMapPin(building);
    }

    const now = new Date();
    const { start: dayStart } = bogotaDayBounds(now);

    const events = await this.prisma.event.findMany({
      where: {
        status: 'PUBLICADO',
        isPublic: true,
        OR: [{ buildingId: building.id }, { buildingId: building.code }],
        endTime: { gte: dayStart },
      },
      orderBy: { startTime: 'asc' },
    });

    const mappedEvents = events.map((r) => this.toMapPinEvent(r, now));

    return {
      buildingId: building.id,
      buildingName: building.name,
      latitude: null,
      longitude: null,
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

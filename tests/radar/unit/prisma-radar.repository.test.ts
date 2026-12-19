import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { PrismaRadarRepository } from '../../../src/modules/radar/repositories/prisma/prisma-radar.repository';

function createPrismaMock() {
  const buildingFindMany = vi.fn();
  const buildingFindFirst = vi.fn();
  const eventFindMany = vi.fn();
  const eventCount = vi.fn();
  const queryRaw = vi.fn();

  const prisma = {
    building: {
      findMany: buildingFindMany,
      findFirst: buildingFindFirst,
    },
    event: {
      findMany: eventFindMany,
      count: eventCount,
    },
    $queryRaw: queryRaw,
  } as unknown as PrismaClient;

  return { prisma, buildingFindMany, buildingFindFirst, eventFindMany, eventCount, queryRaw };
}

describe('PrismaRadarRepository (Map Pins Query Isolation)', () => {
  it('findMapPins without session (includeEvents=false) queries only buildings, returns real/null coords, and runs zero event queries', async () => {
    const { prisma, buildingFindMany, eventFindMany } = createPrismaMock();
    buildingFindMany.mockResolvedValue([
      { id: 'BLQ-A', code: 'BLQ-A', name: 'Bloque A', latitude: 4.78282, longitude: -74.04252 },
      { id: 'BLQ-J', code: 'BLQ-J', name: 'Bloque J', latitude: null, longitude: null },
    ]);
    const repository = new PrismaRadarRepository(prisma);

    const pins = await repository.findMapPins({ date: '2030-03-10' });

    expect(buildingFindMany).toHaveBeenCalledTimes(1);
    expect(eventFindMany).not.toHaveBeenCalled();
    expect(pins).toEqual([
      {
        buildingId: 'BLQ-A',
        buildingName: 'Bloque A',
        latitude: 4.78282,
        longitude: -74.04252,
        totalEvents: 0,
        hasLiveEvents: false,
        events: [],
      },
      {
        buildingId: 'BLQ-J',
        buildingName: 'Bloque J',
        latitude: null,
        longitude: null,
        totalEvents: 0,
        hasLiveEvents: false,
        events: [],
      },
    ]);
  });

  it('findBuildingMapPin without session (includeEvents=false) queries only the building and returns real or null coords', async () => {
    const { prisma, buildingFindFirst, eventFindMany } = createPrismaMock();
    buildingFindFirst
      .mockResolvedValueOnce({
        id: 'BLQ-A',
        code: 'BLQ-A',
        name: 'Bloque A',
        latitude: 4.78282,
        longitude: -74.04252,
      })
      .mockResolvedValueOnce({
        id: 'BLQ-J',
        code: 'BLQ-J',
        name: 'Bloque J',
        latitude: null,
        longitude: null,
      });
    const repository = new PrismaRadarRepository(prisma);

    const pinLocated = await repository.findBuildingMapPin('BLQ-A', false);
    const pinUnlocated = await repository.findBuildingMapPin('BLQ-J', false);

    expect(buildingFindFirst).toHaveBeenCalledTimes(2);
    expect(eventFindMany).not.toHaveBeenCalled();
    expect(pinLocated).toEqual({
      buildingId: 'BLQ-A',
      buildingName: 'Bloque A',
      latitude: 4.78282,
      longitude: -74.04252,
      totalEvents: 0,
      hasLiveEvents: false,
      events: [],
    });
    expect(pinUnlocated).toEqual({
      buildingId: 'BLQ-J',
      buildingName: 'Bloque J',
      latitude: null,
      longitude: null,
      totalEvents: 0,
      hasLiveEvents: false,
      events: [],
    });
  });

  it('non-existent findBuildingMapPin returns null without querying events', async () => {
    const { prisma, buildingFindFirst, eventFindMany } = createPrismaMock();
    buildingFindFirst.mockResolvedValue(null);
    const repository = new PrismaRadarRepository(prisma);

    const pin = await repository.findBuildingMapPin('BLQ-404', false);

    expect(pin).toBeNull();
    expect(buildingFindFirst).toHaveBeenCalledTimes(1);
    expect(eventFindMany).not.toHaveBeenCalled();
  });

  it('authenticated findMapPins and findBuildingMapPin (includeEvents=true) use a single JOIN query each (zero N+1) and preserve real/null coords', async () => {
    const { prisma, buildingFindMany, buildingFindFirst, eventFindMany, queryRaw } = createPrismaMock();
    const now = Date.now();
    queryRaw
      .mockResolvedValueOnce([
        {
          buildingId: 'BLQ-A',
          buildingName: 'Bloque A',
          latitude: 4.78282,
          longitude: -74.04252,
          eventId: '11111111-1111-4111-8111-111111111111',
          eventTitle: 'Charla Activa',
          eventCategory: 'ACADEMICO',
          specificLocation: 'A-201',
          startTime: new Date(now - 60_000),
          endTime: new Date(now + 3_600_000),
        },
      ])
      .mockResolvedValueOnce([
        {
          buildingId: 'BLQ-A',
          buildingName: 'Bloque A',
          latitude: 4.78282,
          longitude: -74.04252,
          eventId: '11111111-1111-4111-8111-111111111111',
          eventTitle: 'Charla Activa',
          eventCategory: 'ACADEMICO',
          specificLocation: 'A-201',
          startTime: new Date(now - 60_000),
          endTime: new Date(now + 3_600_000),
        },
      ])
      .mockResolvedValueOnce([
        {
          buildingId: 'BLQ-J',
          buildingName: 'Bloque J',
          latitude: null,
          longitude: null,
          eventId: null,
          eventTitle: null,
          eventCategory: null,
          specificLocation: null,
          startTime: null,
          endTime: null,
        },
      ])
      .mockResolvedValueOnce([]);
    const repository = new PrismaRadarRepository(prisma);

    const pins = await repository.findMapPins({}, true);
    const singlePin = await repository.findBuildingMapPin('BLQ-A', true);
    const emptyUnlocatedPin = await repository.findBuildingMapPin('BLQ-J', true);
    const missingPin = await repository.findBuildingMapPin('BLQ-404', true);

    expect(buildingFindMany).not.toHaveBeenCalled();
    expect(buildingFindFirst).not.toHaveBeenCalled();
    expect(eventFindMany).not.toHaveBeenCalled();
    expect(queryRaw).toHaveBeenCalledTimes(4);

    const pinsSql = (queryRaw.mock.calls[0][0] as { strings: string[] }).strings.join('?');
    expect(pinsSql).toContain('INNER JOIN "events_schema"."events"');
    expect(pinsSql).toContain(`e."status" = 'PUBLICADO'`);
    expect(pinsSql).toContain('e."is_public" = true');
    const singleSql = (queryRaw.mock.calls[1][0] as { strings: string[] }).strings.join('?');
    expect(singleSql).toContain('LEFT JOIN "events_schema"."events"');

    expect(pins).toHaveLength(1);
    expect(pins[0].buildingId).toBe('BLQ-A');
    expect(pins[0].latitude).toBe(4.78282);
    expect(pins[0].longitude).toBe(-74.04252);
    expect(pins[0].totalEvents).toBe(1);
    expect(pins[0].hasLiveEvents).toBe(true);
    expect(singlePin?.latitude).toBe(4.78282);
    expect(singlePin?.longitude).toBe(-74.04252);
    expect(singlePin?.events[0].title).toBe('Charla Activa');
    expect(emptyUnlocatedPin).toEqual({
      buildingId: 'BLQ-J',
      buildingName: 'Bloque J',
      latitude: null,
      longitude: null,
      totalEvents: 0,
      hasLiveEvents: false,
      events: [],
    });
    expect(missingPin).toBeNull();
  });

  it('findRadarEvents and findFeaturedEvents avoid full-table building scans and restrict to PUBLICADO + isPublic', async () => {
    const { prisma, buildingFindMany, eventFindMany, eventCount, queryRaw } = createPrismaMock();
    eventFindMany.mockResolvedValue([]);
    eventCount.mockResolvedValue(0);
    queryRaw.mockResolvedValue([{ activeCount: 0, upcomingCount: 0 }]);
    const repository = new PrismaRadarRepository(prisma);

    await repository.findRadarEvents({ page: 1, limit: 10 });
    await repository.findFeaturedEvents(6);

    expect(buildingFindMany).not.toHaveBeenCalled();
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(eventFindMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({ status: 'PUBLICADO', isPublic: true }),
        include: { building: { select: { name: true } } },
      }),
    );
    expect(eventFindMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({ status: 'PUBLICADO', isPublic: true, isFeatured: true }),
        include: { building: { select: { name: true } } },
      }),
    );
    expect(eventCount).toHaveBeenCalledTimes(1);
    expect(eventCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: 'PUBLICADO', isPublic: true }),
      }),
    );
  });

  it('findRadarEvents with search uses normalize_search_text and escapes LIKE wildcards in PostgreSQL', async () => {
    const { prisma, queryRaw, eventFindMany } = createPrismaMock();
    const start = new Date('2030-05-10T18:00:00.000Z');
    const end = new Date('2030-05-10T20:00:00.000Z');
    const createdAt = new Date('2030-05-01T12:00:00.000Z');

    queryRaw
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([
        {
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Concierto de Música 100%',
          description: 'Festival sinfónico',
          category: 'CULTURAL',
          facultyId: null,
          organizerId: 'org-1',
          organizerName: 'Bienestar',
          buildingId: 'b-1',
          buildingName: 'Auditorio',
          specificLocation: 'Sala 1',
          startTime: start,
          endTime: end,
          status: 'PUBLICADO',
          accessType: 'LIBRE',
          price: '0.00',
          isPublic: true,
          requiresRegistration: false,
          maxCapacity: null,
          availableCapacity: null,
          imageUrl: null,
          tags: ['musica'],
          modality: 'PRESENCIAL',
          isFeatured: false,
          createdAt,
        },
      ])
      .mockResolvedValueOnce([{ activeCount: 0, upcomingCount: 1 }]);

    const repository = new PrismaRadarRepository(prisma);
    const result = await repository.findRadarEvents({
      page: 1,
      limit: 10,
      search: 'musica_100%',
      startDate: '2030-05-10T00:00:00.000-05:00',
      endDate: '2030-05-10T23:59:59.999-05:00',
    });

    expect(eventFindMany).not.toHaveBeenCalled();
    expect(queryRaw).toHaveBeenCalledTimes(3);
    const countCall = queryRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    expect(countCall.strings.join('?')).toContain('normalize_search_text');
    expect(countCall.strings.join('?')).toContain('normalize_search_tags');
    expect(countCall.values).toContain('musica\\_100\\%');
    expect(result).toMatchObject({
      total: 1,
      activeCount: 0,
      upcomingCount: 1,
      events: [
        expect.objectContaining({
          title: 'Concierto de Música 100%',
          buildingName: 'Auditorio',
          price: '0.00',
        }),
      ],
    });
  });
});

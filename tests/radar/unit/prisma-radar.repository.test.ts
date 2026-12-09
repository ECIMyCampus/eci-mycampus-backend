import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { PrismaRadarRepository } from '../../../src/modules/radar/repositories/prisma/prisma-radar.repository';

function createPrismaMock() {
  const buildingFindMany = vi.fn();
  const buildingFindFirst = vi.fn();
  const eventFindMany = vi.fn();
  const eventCount = vi.fn();

  const prisma = {
    building: {
      findMany: buildingFindMany,
      findFirst: buildingFindFirst,
    },
    event: {
      findMany: eventFindMany,
      count: eventCount,
    },
  } as unknown as PrismaClient;

  return { prisma, buildingFindMany, buildingFindFirst, eventFindMany, eventCount };
}

describe('PrismaRadarRepository (Map Pins Query Isolation)', () => {
  it('findMapPins sin sesión (includeEvents=false) consulta solo edificios y ejecuta cero consultas a eventos', async () => {
    const { prisma, buildingFindMany, eventFindMany } = createPrismaMock();
    buildingFindMany.mockResolvedValue([
      { id: 'BLQ-A', code: 'BLQ-A', name: 'Bloque A' },
      { id: 'BLQ-C', code: 'BLQ-C', name: 'Bloque C' },
    ]);
    const repository = new PrismaRadarRepository(prisma);

    const pins = await repository.findMapPins({ date: '2030-03-10' });

    expect(buildingFindMany).toHaveBeenCalledTimes(1);
    expect(eventFindMany).not.toHaveBeenCalled();
    expect(pins).toEqual([
      {
        buildingId: 'BLQ-A',
        buildingName: 'Bloque A',
        latitude: null,
        longitude: null,
        totalEvents: 0,
        hasLiveEvents: false,
        events: [],
      },
      {
        buildingId: 'BLQ-C',
        buildingName: 'Bloque C',
        latitude: null,
        longitude: null,
        totalEvents: 0,
        hasLiveEvents: false,
        events: [],
      },
    ]);
  });

  it('findBuildingMapPin sin sesión (includeEvents=false) consulta solo el edificio y ejecuta cero consultas a eventos', async () => {
    const { prisma, buildingFindFirst, eventFindMany } = createPrismaMock();
    buildingFindFirst.mockResolvedValue({ id: 'BLQ-A', code: 'BLQ-A', name: 'Bloque A' });
    const repository = new PrismaRadarRepository(prisma);

    const pin = await repository.findBuildingMapPin('BLQ-A', false);

    expect(buildingFindFirst).toHaveBeenCalledTimes(1);
    expect(eventFindMany).not.toHaveBeenCalled();
    expect(pin).toEqual({
      buildingId: 'BLQ-A',
      buildingName: 'Bloque A',
      latitude: null,
      longitude: null,
      totalEvents: 0,
      hasLiveEvents: false,
      events: [],
    });
  });

  it('findBuildingMapPin inexistente retorna null sin consultar eventos', async () => {
    const { prisma, buildingFindFirst, eventFindMany } = createPrismaMock();
    buildingFindFirst.mockResolvedValue(null);
    const repository = new PrismaRadarRepository(prisma);

    const pin = await repository.findBuildingMapPin('BLQ-404', false);

    expect(pin).toBeNull();
    expect(buildingFindFirst).toHaveBeenCalledTimes(1);
    expect(eventFindMany).not.toHaveBeenCalled();
  });

  it('findMapPins y findBuildingMapPin autenticados (includeEvents=true) consultan eventos públicos publicados', async () => {
    const { prisma, buildingFindMany, buildingFindFirst, eventFindMany } = createPrismaMock();
    const now = Date.now();
    buildingFindMany.mockResolvedValue([
      { id: 'BLQ-A', code: 'BLQ-A', name: 'Bloque A' },
      { id: 'BLQ-B', code: 'BLQ-B', name: 'Bloque B' },
    ]);
    buildingFindFirst.mockResolvedValue({ id: 'BLQ-A', code: 'BLQ-A', name: 'Bloque A' });
    eventFindMany.mockResolvedValue([
      {
        id: '11111111-1111-4111-8111-111111111111',
        buildingId: 'BLQ-A',
        title: 'Charla Activa',
        category: 'ACADEMICO',
        specificLocation: 'A-201',
        startTime: new Date(now - 60_000),
        endTime: new Date(now + 3_600_000),
      },
    ]);
    const repository = new PrismaRadarRepository(prisma);

    const pins = await repository.findMapPins({}, true);
    const singlePin = await repository.findBuildingMapPin('BLQ-A', true);

    expect(buildingFindMany).toHaveBeenCalledTimes(1);
    expect(buildingFindFirst).toHaveBeenCalledTimes(1);
    expect(eventFindMany).toHaveBeenCalledTimes(2);
    expect(pins).toHaveLength(1);
    expect(pins[0].buildingId).toBe('BLQ-A');
    expect(pins[0].totalEvents).toBe(1);
    expect(pins[0].hasLiveEvents).toBe(true);
    expect(singlePin?.events[0].title).toBe('Charla Activa');
    expect(eventFindMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({ status: 'PUBLICADO', isPublic: true }),
      }),
    );
    expect(eventFindMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({ status: 'PUBLICADO', isPublic: true }),
      }),
    );
  });

  it('findRadarEvents y findFeaturedEvents siempre restringen consultas Prisma a status PUBLICADO e isPublic true', async () => {
    const { prisma, buildingFindMany, eventFindMany, eventCount } = createPrismaMock();
    buildingFindMany.mockResolvedValue([]);
    eventFindMany.mockResolvedValue([]);
    eventCount.mockResolvedValue(0);
    const repository = new PrismaRadarRepository(prisma);

    await repository.findRadarEvents({ page: 1, limit: 10 });
    await repository.findFeaturedEvents(6);

    expect(eventFindMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({ status: 'PUBLICADO', isPublic: true }),
      }),
    );
    expect(eventFindMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({ status: 'PUBLICADO', isPublic: true, isFeatured: true }),
      }),
    );
    expect(eventCount).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({ status: 'PUBLICADO', isPublic: true }),
      }),
    );
    expect(eventCount).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({ status: 'PUBLICADO', isPublic: true }),
      }),
    );
    expect(eventCount).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        where: expect.objectContaining({ status: 'PUBLICADO', isPublic: true }),
      }),
    );
  });
});

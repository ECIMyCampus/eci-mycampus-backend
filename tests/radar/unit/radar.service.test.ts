import { describe, expect, it, beforeEach, vi } from 'vitest';
import { RadarServiceImpl } from '../../../src/modules/radar/services/impl/radar.service.impl';
import { RadarQuerySchema } from '../../../src/modules/radar/models/dto/request/radar.request.dto';
import { buildRadarEvent, InMemoryRadarRepository } from '../support/fixtures';
import { ResourceNotFoundException } from '../../../src/shared/errors/app.exception';

describe('RadarService (Unit)', () => {
  let repository: InMemoryRadarRepository;
  let service: RadarServiceImpl;

  beforeEach(() => {
    repository = new InMemoryRadarRepository();
    service = new RadarServiceImpl(repository);
  });

  describe('getRadarFeed', () => {
    it('returns paginated feed with active and upcoming event metrics', async () => {
      repository.events = [
        buildRadarEvent({
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Charla Activa',
          temporalStatus: 'EN_CURSO',
          isLive: true,
        }),
        buildRadarEvent({
          id: '22222222-2222-4222-8222-222222222222',
          title: 'Charla Próxima',
          temporalStatus: 'PROXIMO',
          isLive: false,
        }),
      ];

      const res = await service.getRadarFeed({ page: 1, limit: 10 });
      expect(res.data).toHaveLength(2);
      expect(res.pagination.total).toBe(2);
      expect(res.pagination.totalPages).toBe(1);
      expect(res.activeEventsCount).toBe(1);
      expect(res.upcomingEventsCount).toBe(1);
    });

    it('applies user affinity scoring when the user is authenticated', async () => {
      const SAME_TIME = '2026-11-20T10:00:00.000Z';
      repository.users.set('u-student', {
        userId: 'u-student',
        facultyId: 'fac-sistemas',
        interests: ['ciberseguridad'],
      });

      repository.events = [
        buildRadarEvent({
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Taller Cocina',
          tags: ['gastronomia'],
          startTime: SAME_TIME,
        }),
        buildRadarEvent({
          id: '22222222-2222-4222-8222-222222222222',
          title: 'Ethical Hacking Workshop',
          tags: ['ciberseguridad'],
          startTime: SAME_TIME,
        }),
      ];

      const res = await service.getRadarFeed({ page: 1, limit: 10 }, 'u-student');
      expect(res.data[0].id).toBe('22222222-2222-4222-8222-222222222222');
      expect(res.data[0].title).toBe('Ethical Hacking Workshop');
    });
  });

  describe('getFeaturedEvents', () => {
    it('returns showcase of featured flagship events (RF-RAD-04)', async () => {
      repository.events = [
        buildRadarEvent({ id: '11111111-1111-4111-8111-111111111111', isFeatured: true, title: 'Insignia 1' }),
        buildRadarEvent({ id: '22222222-2222-4222-8222-222222222222', isFeatured: false, title: 'Común' }),
        buildRadarEvent({ id: '33333333-3333-4333-8333-333333333333', isFeatured: true, title: 'Insignia 2' }),
      ];

      const featured = await service.getFeaturedEvents();
      expect(featured).toHaveLength(2);
      expect(featured.map((f) => f.title)).toEqual(['Insignia 1', 'Insignia 2']);
    });
  });

  describe('getMapPins and getBuildingMapPin', () => {
    beforeEach(() => {
      repository.mapPins = [
        {
          buildingId: 'BLQ-A',
          buildingName: 'Bloque A - Aulas',
          latitude: 4.782,
          longitude: -74.043,
          totalEvents: 2,
          hasLiveEvents: true,
          events: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              title: 'Evento Vivo',
              category: 'ACADEMICO',
              specificLocation: 'A-201',
              startTime: '2026-11-20T10:00:00Z',
              endTime: '2026-11-20T12:00:00Z',
              temporalStatus: 'EN_CURSO',
              isLive: true,
            },
            {
              id: '22222222-2222-4222-8222-222222222222',
              title: 'Evento Tarde',
              category: 'CULTURAL',
              specificLocation: 'A-Auditorio',
              startTime: '2026-11-20T15:00:00Z',
              endTime: '2026-11-20T17:00:00Z',
              temporalStatus: 'PROXIMO',
              isLive: false,
            },
          ],
        },
      ];
    });

    it('RF-MAP-02: delegates includeEvents to repository and returns pins without events when includeEvents is false', async () => {
      const findMapPinsSpy = vi.spyOn(repository, 'findMapPins');

      const sanitized = await service.getMapPins({});
      expect(findMapPinsSpy).toHaveBeenCalledWith({}, false);
      expect(sanitized).toHaveLength(1);
      expect(sanitized[0].totalEvents).toBe(0);
      expect(sanitized[0].hasLiveEvents).toBe(false);
      expect(sanitized[0].events).toEqual([]);

      const pins = await service.getMapPins({}, true);
      expect(findMapPinsSpy).toHaveBeenCalledWith({}, true);
      expect(pins).toHaveLength(1);
      expect(pins[0].buildingId).toBe('BLQ-A');
      expect(pins[0].totalEvents).toBe(2);
      expect(pins[0].hasLiveEvents).toBe(true);
    });

    it('RF-MAP-03: delegates includeEvents to repository for a specific building', async () => {
      const findBuildingPinSpy = vi.spyOn(repository, 'findBuildingMapPin');

      const sanitized = await service.getBuildingMapPin('BLQ-A');
      expect(findBuildingPinSpy).toHaveBeenCalledWith('BLQ-A', false);
      expect(sanitized.buildingName).toBe('Bloque A - Aulas');
      expect(sanitized.events).toEqual([]);

      const pin = await service.getBuildingMapPin('BLQ-A', true);
      expect(findBuildingPinSpy).toHaveBeenCalledWith('BLQ-A', true);
      expect(pin.buildingName).toBe('Bloque A - Aulas');
      expect(pin.events).toHaveLength(2);
    });

    it('RF-MAP-03: throws ResourceNotFoundException when the building does not exist', async () => {
      await expect(service.getBuildingMapPin('BLQ-INEXISTENTE')).rejects.toThrow(ResourceNotFoundException);
    });
  });

  describe('PR-7.4 RadarQuerySchema q/search validation (MC-RN-101)', () => {
    it('gives precedence to q over search and rejects strings shorter than 2 or longer than 100 chars', () => {
      const parsed = RadarQuerySchema.parse({ q: 'robotica', search: 'musica' });
      expect('search' in parsed ? parsed.search : undefined).toBe('robotica');

      expect(() => RadarQuerySchema.parse({ q: 'a' })).toThrow();
      expect(() => RadarQuerySchema.parse({ search: 'x' })).toThrow();
      expect(() => RadarQuerySchema.parse({ q: 'a'.repeat(101) })).toThrow();
    });
  });
});

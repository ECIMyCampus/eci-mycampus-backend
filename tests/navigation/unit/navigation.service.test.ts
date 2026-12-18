import { describe, expect, it } from 'vitest';
import { NavigationServiceImpl } from '../../../src/modules/campus';
import { createInMemoryNavigationRepository } from '../../campus/support/fixtures';
import {
  BadRequestException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';

describe('NavigationService (RF-NAV-01 Assisted Spatial Navigation)', () => {
  const service = new NavigationServiceImpl(createInMemoryNavigationRepository());

  describe('getCampusNodes', () => {
    it('returns the repository node list linking buildingId or null', async () => {
      const nodes = await service.getCampusNodes();
      expect(nodes).toHaveLength(13);
      expect(nodes.find((n) => n.code === 'BLQ-A')?.buildingId).toBe('bld-blq-a');
      expect(nodes.find((n) => n.code === 'BIB-LLR')?.buildingId).toBe('bld-bib-llr');
      expect(nodes.find((n) => n.code === 'PLAZOLETA')?.buildingId).toBeNull();
      expect(nodes.find((n) => n.code === 'COLISEO')?.buildingId).toBeNull();
    });
  });

  describe('calculateRoute', () => {
    it('calculates optimal route, distance, and estimated time between two buildings', async () => {
      const route = await service.calculateRoute({ from: 'BLQ-A', to: 'BLQ-B' });

      expect(route.from).toBe('BLQ-A');
      expect(route.to).toBe('BLQ-B');
      expect(route.totalDistanceMeters).toBe(110);
      expect(route.estimatedMinutes).toBeGreaterThanOrEqual(1);
      expect(route.accessible).toBe(true);
      expect(route.path).toEqual(['BLQ-A', 'PLAZOLETA', 'BLQ-B']);
      expect(route.steps).toHaveLength(3);
    });

    it('resolves origin/destination by node UUID or linked buildingId', async () => {
      const route = await service.calculateRoute({ from: 'nav-blq-a', to: 'bld-blq-e' });
      expect(route.from).toBe('BLQ-A');
      expect(route.to).toBe('BLQ-E');
      expect(route.totalDistanceMeters).toBe(85);
      expect(route.path).toEqual(['BLQ-A', 'PLAZOLETA', 'BLQ-E']);
    });

    it('returns an immediate single step when origin and destination are identical', async () => {
      const route = await service.calculateRoute({ from: 'BLQ-A', to: 'BLQ-A' });
      expect(route.totalDistanceMeters).toBe(0);
      expect(route.estimatedMinutes).toBe(0);
      expect(route.path).toEqual(['BLQ-A']);
    });

    it('marks accessible=false when the route uses stairs and blocks it when accessibleOnly=true', async () => {
      const nonAccessible = await service.calculateRoute({
        from: 'BLQ-H',
        to: 'BLQ-I',
        accessibleOnly: false,
      });
      expect(nonAccessible.accessible).toBe(false);

      await expect(
        service.calculateRoute({ from: 'BLQ-H', to: 'BLQ-I', accessibleOnly: true }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws ResourceNotFoundException when either node does not exist', async () => {
      await expect(
        service.calculateRoute({ from: 'BLQ-INEXISTENTE', to: 'BLQ-A' }),
      ).rejects.toThrow(ResourceNotFoundException);
    });
  });
});

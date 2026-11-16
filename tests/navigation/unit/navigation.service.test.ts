import { describe, expect, it } from 'vitest';
import { NavigationServiceImpl } from '../../../src/modules/navigation/services/navigation.service';
import { BadRequestException, ResourceNotFoundException } from '../../../src/shared/errors/app.exception';

describe('NavigationService (RF-NAV-01 Navegación espacial asistida)', () => {
  const service = new NavigationServiceImpl();

  describe('getCampusNodes', () => {
    it('retorna la lista de nodos y bloques del campus', () => {
      const nodes = service.getCampusNodes();
      expect(nodes.length).toBeGreaterThanOrEqual(10);
      expect(nodes.some((n) => n.code === 'BLQ-A')).toBe(true);
      expect(nodes.some((n) => n.code === 'BIB-LLR')).toBe(true);
    });
  });

  describe('calculateRoute', () => {
    it('calcula la ruta óptima, distancia y tiempo estimado entre dos bloques', () => {
      const route = service.calculateRoute({ from: 'BLQ-A', to: 'BLQ-B' });

      expect(route.from).toBe('BLQ-A');
      expect(route.to).toBe('BLQ-B');
      expect(route.totalDistanceMeters).toBe(110); // BLQ-A -> Plazoleta (50m) + Plazoleta -> BLQ-B (60m)
      expect(route.estimatedMinutes).toBeGreaterThanOrEqual(1);
      expect(route.path).toEqual(['BLQ-A', 'PLAZOLETA', 'BLQ-B']);
      expect(route.steps).toHaveLength(3);
    });

    it('retorna paso único inmediato si el origen y destino son idénticos', () => {
      const route = service.calculateRoute({ from: 'BLQ-A', to: 'BLQ-A' });
      expect(route.totalDistanceMeters).toBe(0);
      expect(route.estimatedMinutes).toBe(0);
      expect(route.path).toEqual(['BLQ-A']);
    });

    it('respeta la restricción de rutas accesibles para personas con movilidad reducida', () => {
      // BLQ-H a BLQ-I tiene escaleras (no accesible)
      expect(() =>
        service.calculateRoute({ from: 'BLQ-H', to: 'BLQ-I', accessibleOnly: true }),
      ).toThrow(BadRequestException);
    });

    it('lanza ResourceNotFoundException si alguno de los bloques no existe', () => {
      expect(() =>
        service.calculateRoute({ from: 'BLQ-INEXISTENTE', to: 'BLQ-A' }),
      ).toThrow(ResourceNotFoundException);
    });
  });
});

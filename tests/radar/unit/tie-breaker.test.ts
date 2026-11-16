import { describe, expect, it } from 'vitest';
import { TieBreakerService, type UserContextForTieBreaker } from '../../../src/modules/radar/services/tie-breaker.service';
import { buildRadarEvent } from '../support/fixtures';

describe('TieBreakerService (RN-007 Algoritmo determinista de desempate)', () => {
  const service = new TieBreakerService();

  it('ordena primariamente por hora de inicio cronológica', () => {
    const e1 = buildRadarEvent({
      id: 'evt-1',
      title: 'Tarde',
      startTime: '2026-11-20T14:00:00.000Z',
    });
    const e2 = buildRadarEvent({
      id: 'evt-2',
      title: 'Temprano',
      startTime: '2026-11-20T08:00:00.000Z',
    });

    const sorted = service.sort([e1, e2]);
    expect(sorted[0].id).toBe('evt-2');
    expect(sorted[1].id).toBe('evt-1');
  });

  describe('Desempate en la misma franja horaria (misma startTime)', () => {
    const SAME_START = '2026-11-20T10:00:00.000Z';

    it('1º Desempate: prioriza evento con mayor afinidad a los intereses y facultad del usuario', () => {
      const user: UserContextForTieBreaker = {
        userId: 'u1',
        facultyId: 'fac-sistemas',
        interests: ['inteligencia artificial', 'python'],
      };

      const eNoMatch = buildRadarEvent({
        id: 'evt-general',
        title: 'Taller de Guitarra',
        category: 'CULTURAL',
        facultyId: null,
        tags: ['musica', 'arte'],
        startTime: SAME_START,
        createdAt: '2026-11-01T10:00:00.000Z',
      });

      const eInterestMatch = buildRadarEvent({
        id: 'evt-ai',
        title: 'Seminario Deep Learning',
        category: 'ACADEMICO',
        facultyId: 'fac-sistemas',
        tags: ['inteligencia artificial', 'machine learning'],
        startTime: SAME_START,
        createdAt: '2026-11-05T10:00:00.000Z', // Creado después
      });

      const sorted = service.sort([eNoMatch, eInterestMatch], user);
      expect(sorted[0].id).toBe('evt-ai');
      expect(sorted[1].id).toBe('evt-general');
    });

    it('2º Desempate: si hay igualdad de afinidad, prioriza carácter oficial institucional', () => {
      const eEstudiantil = buildRadarEvent({
        id: 'evt-estudiantil',
        title: 'Torneo FIFA',
        category: 'ESTUDIANTIL',
        tags: ['videojuegos'],
        startTime: SAME_START,
        createdAt: '2026-11-01T10:00:00.000Z',
      });

      const eInstitucional = buildRadarEvent({
        id: 'evt-institucional',
        title: 'Cátedra Rectoría Julio Garavito',
        category: 'INSTITUCIONAL',
        tags: ['institucional'],
        isFeatured: true,
        startTime: SAME_START,
        createdAt: '2026-11-05T10:00:00.000Z', // Creado después
      });

      const sorted = service.sort([eEstudiantil, eInstitucional]); // Sin usuario autenticado
      expect(sorted[0].id).toBe('evt-institucional');
      expect(sorted[1].id).toBe('evt-estudiantil');
    });

    it('3º Desempate: si afinidad y oficialidad son iguales, prioriza orden cronológico de registro (más antiguo primero)', () => {
      const eOlder = buildRadarEvent({
        id: 'evt-older',
        title: 'Taller Antiguo',
        category: 'ACADEMICO',
        startTime: SAME_START,
        createdAt: '2026-11-01T10:00:00.000Z', // Más antiguo
      });

      const eNewer = buildRadarEvent({
        id: 'evt-newer',
        title: 'Taller Reciente',
        category: 'ACADEMICO',
        startTime: SAME_START,
        createdAt: '2026-11-08T10:00:00.000Z', // Más nuevo
      });

      const sorted = service.sort([eNewer, eOlder]);
      expect(sorted[0].id).toBe('evt-older');
      expect(sorted[1].id).toBe('evt-newer');
    });

    it('4º Desempate: si todo coincide, el ordenamiento es determinista por ID', () => {
      const eA = buildRadarEvent({
        id: '00000000-0000-0000-0000-000000000001',
        title: 'Evento A',
        startTime: SAME_START,
        createdAt: '2026-11-01T10:00:00.000Z',
      });

      const eB = buildRadarEvent({
        id: '00000000-0000-0000-0000-000000000002',
        title: 'Evento B',
        startTime: SAME_START,
        createdAt: '2026-11-01T10:00:00.000Z',
      });

      const sorted1 = service.sort([eB, eA]);
      const sorted2 = service.sort([eA, eB]);

      expect(sorted1.map((e) => e.id)).toEqual(['00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002']);
      expect(sorted2.map((e) => e.id)).toEqual(['00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002']);
    });
  });
});

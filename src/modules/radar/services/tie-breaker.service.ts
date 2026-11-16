import type { RadarEventItemDTO } from '../models/dto/response/radar.response.dto';

export interface UserContextForTieBreaker {
  userId?: string;
  facultyId?: string | null;
  interests?: string[];
}

export class TieBreakerService {
  /**
   * Ordena determinísticamente una lista de eventos aplicando las reglas de RN-007:
   * 1. Franja horaria / hora de inicio (cronológico).
   * 2. En empate de hora de inicio (misma franja):
   *    a) Mayor afinidad con los intereses/facultad del usuario (si está autenticado).
   *    b) Mayor carácter oficial institucional (categoría INSTITUCIONAL u organizador oficial).
   *    c) Antigüedad de registro en el sistema (createdAt más antiguo primero).
   *    d) Desempate determinista final por ID.
   */
  sort(events: RadarEventItemDTO[], userContext?: UserContextForTieBreaker): RadarEventItemDTO[] {
    const scored = events.map((event) => ({
      event,
      affinityScore: this.calculateAffinityScore(event, userContext),
      officialScore: this.calculateOfficialScore(event),
      startTimeEpoch: new Date(event.startTime).getTime(),
      createdAtEpoch: new Date(event.createdAt).getTime(),
    }));

    scored.sort((a, b) => {
      // 1. Franja horaria (hora de inicio)
      if (a.startTimeEpoch !== b.startTimeEpoch) {
        return a.startTimeEpoch - b.startTimeEpoch;
      }

      // Empate en franja horaria: aplicar RN-007

      // 2a. Afinidad con el usuario consultante (mayor puntaje primero)
      if (a.affinityScore !== b.affinityScore) {
        return b.affinityScore - a.affinityScore;
      }

      // 2b. Carácter oficial institucional (mayor puntaje primero)
      if (a.officialScore !== b.officialScore) {
        return b.officialScore - a.officialScore;
      }

      // 2c. Orden cronológico de registro (más antiguo primero)
      if (a.createdAtEpoch !== b.createdAtEpoch) {
        return a.createdAtEpoch - b.createdAtEpoch;
      }

      // 2d. Desempate final determinista
      return a.event.id.localeCompare(b.event.id);
    });

    return scored.map((s) => s.event);
  }

  calculateAffinityScore(event: RadarEventItemDTO, user?: UserContextForTieBreaker): number {
    if (!user) return 0;
    let score = 0;

    const userInterests = (user.interests ?? []).map((i) => i.trim().toLowerCase());

    // Coincidencia con facultad del usuario (+15 pts)
    if (user.facultyId && event.facultyId && user.facultyId === event.facultyId) {
      score += 15;
    }

    if (userInterests.length > 0) {
      // Coincidencia con tags del evento (+10 pts por coincidencia)
      for (const tag of event.tags) {
        if (userInterests.includes(tag.trim().toLowerCase())) {
          score += 10;
        }
      }

      // Coincidencia con categoría (+5 pts)
      if (userInterests.includes(event.category.trim().toLowerCase())) {
        score += 5;
      }
    }

    return score;
  }

  calculateOfficialScore(event: RadarEventItemDTO): number {
    let score = 0;
    if (event.category === 'INSTITUCIONAL') {
      score += 20;
    }
    if (event.isFeatured) {
      score += 10;
    }
    return score;
  }
}

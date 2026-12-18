import type { RadarEventItemDTO } from '../models/dto/response/radar.response.dto';

export interface UserContextForTieBreaker {
  userId?: string;
  facultyId?: string | null;
  interests?: string[];
}

export class TieBreakerService {
  /**
   * Deterministically sorts an event list using RN-007 tie-breaking rules:
   * 1. Time slot / start time (chronological).
   * 2. On identical start time (same slot):
   *    a) Higher affinity with the authenticated user's interests/faculty.
   *    b) Higher institutional priority (INSTITUCIONAL category or official organizer).
   *    c) Earlier system creation timestamp (oldest `createdAt` first).
   *    d) Final deterministic tie-breaker by event ID.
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
      // 1. Time slot (start time)
      if (a.startTimeEpoch !== b.startTimeEpoch) {
        return a.startTimeEpoch - b.startTimeEpoch;
      }

      // Tie on time slot: apply RN-007 rules

      // 2a. Affinity with requesting user (highest score first)
      if (a.affinityScore !== b.affinityScore) {
        return b.affinityScore - a.affinityScore;
      }

      // 2b. Official institutional weight (highest score first)
      if (a.officialScore !== b.officialScore) {
        return b.officialScore - a.officialScore;
      }

      // 2c. Registration chronological order (oldest first)
      if (a.createdAtEpoch !== b.createdAtEpoch) {
        return a.createdAtEpoch - b.createdAtEpoch;
      }

      // 2d. Final deterministic tie-breaker
      return a.event.id.localeCompare(b.event.id);
    });

    return scored.map((s) => s.event);
  }

  calculateAffinityScore(event: RadarEventItemDTO, user?: UserContextForTieBreaker): number {
    if (!user) return 0;
    let score = 0;

    const userInterests = (user.interests ?? []).map((i) => i.trim().toLowerCase());

    // Faculty match (+15 pts)
    if (user.facultyId && event.facultyId && user.facultyId === event.facultyId) {
      score += 15;
    }

    if (userInterests.length > 0) {
      // Event tag match (+10 pts per matching tag)
      for (const tag of event.tags) {
        if (userInterests.includes(tag.trim().toLowerCase())) {
          score += 10;
        }
      }

      // Event category match (+5 pts)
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

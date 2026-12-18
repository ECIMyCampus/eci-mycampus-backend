import type { Prisma } from '@prisma/client';
import type { EventCategory } from '../../models/domain/enums';
import type { RadarCriteria } from '../../models/domain/types';
import { bogotaDayBounds } from '../../../../shared/utils/date-filter';

type EventWhere = Prisma.EventWhereInput;

/**
 * Prisma Specification pattern: each filter is an atomic predicate composed with AND
 * inside `radar()` when applicable. Filtering ALWAYS runs in PostgreSQL, never in memory.
 */
export const EventSpecs = {
  isPublished(): EventWhere {
    return { status: 'PUBLICADO' };
  },

  notEndedBefore(now: Date): EventWhere {
    return { endTime: { gte: now } };
  },

  hasCategory(category?: EventCategory): EventWhere | undefined {
    return category ? { category } : undefined;
  },

  belongsToFaculty(facultyId?: string): EventWhere | undefined {
    return facultyId ? { facultyId } : undefined;
  },

  /** Events overlapping the given calendar day in Colombia time (00:00 - 23:59:59.999). */
  occursOn(day?: Date): EventWhere | undefined {
    if (!day) return undefined;
    const { start, end } = bogotaDayBounds(day);
    return { startTime: { lte: end }, endTime: { gte: start } };
  },

  /** Private events are visible only to members of their target faculty. */
  visibleTo(viewerFacultyId?: string | null): EventWhere {
    return viewerFacultyId
      ? { OR: [{ isPublic: true }, { facultyId: viewerFacultyId }] }
      : { isPublic: true };
  },

  radar(criteria: RadarCriteria, now: Date): EventWhere {
    const predicates = [
      EventSpecs.isPublished(),
      EventSpecs.notEndedBefore(now),
      EventSpecs.visibleTo(criteria.viewerFacultyId),
      EventSpecs.hasCategory(criteria.category),
      EventSpecs.belongsToFaculty(criteria.facultyId),
      EventSpecs.occursOn(criteria.date),
    ].filter((p): p is EventWhere => p !== undefined);

    return { AND: predicates };
  },
};


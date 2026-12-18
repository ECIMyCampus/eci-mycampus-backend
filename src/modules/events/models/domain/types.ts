import type { Event } from './event';
import type { Actor } from '../../../../shared/security/identity';
import type { EventCategory, EventReportReason, RegistrationStatus, ReportStatus } from './enums';

export interface Registration {
  id: string;
  eventId: string;
  userId: string;
  status: RegistrationStatus;
  registeredAt: Date;
  cancelledAt: Date | null;
}

export interface EventReport {
  id?: string;
  eventId: string;
  reporterUserId: string;
  reason: EventReportReason;
  description: string | null;
  status: ReportStatus;
  createdAt?: Date;
}

/** Radar read projection: event entity + aggregated counts. */
export interface EventWithStats {
  event: Event;
  registrationsCount: number;
  favoritesCount: number;
}

export type { Actor };

/** Normalized Radar query criteria (stripped of HTTP transport details). */
export interface RadarCriteria {
  category?: EventCategory;
  facultyId?: string;
  date?: Date;
  limit: number;
  viewerFacultyId?: string | null;
}

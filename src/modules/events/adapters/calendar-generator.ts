import type { EventStatus } from '../models/domain/enums';

export interface ICalendarEventData {
  id: string;
  title: string;
  description: string;
  location: string;
  address?: string;
  modality?: string;
  startTime: Date;
  endTime: Date;
  status?: EventStatus | 'CONFIRMED' | 'CANCELLED' | string;
  sequence?: number;
  lastModified?: Date;
  organizerName?: string;
  organizerEmail?: string;
  url?: string;
  uidDomain?: string;
}

/** Port for generating iCalendar (RFC 5545) payloads from event details. */
export interface ICalendarGenerator {
  generateIcs(event: ICalendarEventData): string;
}

export interface ICalendarEventData {
  id: string;
  title: string;
  description: string;
  location: string;
  startTime: Date;
  endTime: Date;
  organizerName?: string;
  organizerEmail?: string;
  url?: string;
}

/** Port for generating iCalendar (RFC 5545) payloads from event details. */
export interface ICalendarGenerator {
  generateIcs(event: ICalendarEventData): string;
}

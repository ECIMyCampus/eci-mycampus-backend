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

export class ICalendarGeneratorService {
  /**
   * Genera una cadena iCalendar conforme a la especificación estándar RFC 5545 (RF-EVT-14, RNF-COM-01).
   * Compatible nativamente con Google Calendar, Apple Calendar, Microsoft Outlook.
   */
  generateIcs(event: ICalendarEventData): string {
    const formatUtc = (date: Date): string => {
      return date
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}/, '');
    };

    const escapeText = (str: string): string => {
      return (str || '')
        .replace(/\\/g, '\\\\')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,')
        .replace(/\r\n/g, '\\n')
        .replace(/\n/g, '\\n');
    };

    const now = formatUtc(new Date());
    const dtStart = formatUtc(event.startTime);
    const dtEnd = formatUtc(event.endTime);
    const summary = escapeText(event.title);
    const description = escapeText(event.description);
    const location = escapeText(event.location);
    const orgName = event.organizerName ? escapeText(event.organizerName) : 'ECI MyCampus';
    const orgEmail = event.organizerEmail || 'eventos@escuelaing.edu.co';
    const uid = `${event.id}@ecimycampus.escuelaing.edu.co`;

    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Escuela Colombiana de Ingenieria Julio Garavito//ECI MyCampus//ES',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTAMP:${now}`,
      `DTSTART:${dtStart}`,
      `DTEND:${dtEnd}`,
      `SUMMARY:${summary}`,
      `DESCRIPTION:${description}`,
      `LOCATION:${location}`,
      `ORGANIZER;CN=${orgName}:mailto:${orgEmail}`,
      'STATUS:CONFIRMED',
      ...(event.url ? [`URL:${event.url}`] : []),
      'END:VEVENT',
      'END:VCALENDAR',
    ];

    return lines.join('\r\n') + '\r\n';
  }
}

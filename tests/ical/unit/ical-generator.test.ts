import { describe, expect, it } from 'vitest';
import { ICalendarGeneratorService } from '../../../src/modules/ical/services/ical-generator.service';

describe('ICalendarGeneratorService (RF-EVT-14, RFC 5545)', () => {
  const service = new ICalendarGeneratorService();

  it('genera estructura válida iCalendar RFC 5545 con campos estándar', () => {
    const ics = service.generateIcs({
      id: '11111111-1111-4111-8111-111111111111',
      title: 'Hackathon ECI 2026',
      description: 'Maratón de desarrollo de software\nReglas y detalles en web',
      location: 'Bloque A - A-201',
      startTime: new Date('2026-11-20T10:00:00.000Z'),
      endTime: new Date('2026-11-20T18:00:00.000Z'),
      organizerName: 'Semillero Algoritmia',
      organizerEmail: 'algoritmia@escuelaing.edu.co',
      url: 'https://ecimycampus.escuelaing.edu.co/events/11111111-1111-4111-8111-111111111111',
    });

    expect(ics).toContain('BEGIN:VCALENDAR');
    expect(ics).toContain('VERSION:2.0');
    expect(ics).toContain('BEGIN:VEVENT');
    expect(ics).toContain('UID:11111111-1111-4111-8111-111111111111@ecimycampus.escuelaing.edu.co');
    expect(ics).toContain('SUMMARY:Hackathon ECI 2026');
    expect(ics).toContain('DESCRIPTION:Maratón de desarrollo de software\\nReglas y detalles en web');
    expect(ics).toContain('LOCATION:Bloque A - A-201');
    expect(ics).toContain('DTSTART:20261120T100000Z');
    expect(ics).toContain('DTEND:20261120T180000Z');
    expect(ics).toContain('ORGANIZER;CN=Semillero Algoritmia:mailto:algoritmia@escuelaing.edu.co');
    expect(ics).toContain('STATUS:CONFIRMED');
    expect(ics).toContain('END:VEVENT');
    expect(ics).toContain('END:VCALENDAR');
  });
});

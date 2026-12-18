import { execFileSync } from 'node:child_process';
import path from 'node:path';
import ICAL from 'ical.js';
import { describe, expect, it } from 'vitest';
import {
  extractCalendarEmailAddress,
  foldIcalLine,
  ICalendarGeneratorService,
} from '../../../src/modules/events';

interface ParsedIcsDocument {
  readonly rawLines: string[];
  readonly unfoldedLines: string[];
  readonly calendarProps: Map<string, string>;
  readonly timezones: Array<{
    readonly props: Map<string, string>;
    readonly standards: Array<Map<string, string>>;
  }>;
  readonly events: Array<Map<string, string>>;
}

function unescapeIcalText(value: string): string {
  return value.replace(/\\(\\|n|N|,|;)/g, (_match, escaped: string) => {
    if (escaped === 'n' || escaped === 'N') return '\n';
    return escaped;
  });
}

function findUnquotedColonIndex(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ':' && !inQuotes) {
      return i;
    }
  }
  return -1;
}

/**
 * Lightweight strict RFC 5545 structural validator & parser used by PR-3.9 tests:
 * verifies CRLF endings, <= 75 UTF-8 octets per physical line, valid unfolding,
 * balanced BEGIN/END component hierarchy, and exact property extraction.
 */
function parseAndValidateRfc5545(ics: string): ParsedIcsDocument {
  expect(ics.endsWith('\r\n')).toBe(true);
  // Every newline in the raw payload must be part of CRLF.
  expect(ics.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);

  const rawLines = ics.slice(0, -2).split('\r\n');
  for (const physicalLine of rawLines) {
    expect(Buffer.byteLength(physicalLine, 'utf8')).toBeLessThanOrEqual(75);
  }

  // RFC 5545 §3.1 unfolding: CRLF immediately followed by a single linear whitespace char (SPACE or HTAB).
  const unfoldedText = ics.replace(/\r\n[ \t]/g, '');
  const unfoldedLines = unfoldedText.slice(0, -2).split('\r\n');

  const stack: string[] = [];
  const calendarProps = new Map<string, string>();
  const timezones: ParsedIcsDocument['timezones'] = [];
  const events: Array<Map<string, string>> = [];

  for (const line of unfoldedLines) {
    const colonIdx = findUnquotedColonIndex(line);
    expect(colonIdx).toBeGreaterThan(0);
    const keyPart = line.slice(0, colonIdx);
    const valuePart = line.slice(colonIdx + 1);

    if (keyPart === 'BEGIN') {
      stack.push(valuePart);
      if (valuePart === 'VTIMEZONE') {
        expect(stack).toEqual(['VCALENDAR', 'VTIMEZONE']);
        timezones.push({ props: new Map(), standards: [] });
      } else if (valuePart === 'STANDARD') {
        expect(stack).toEqual(['VCALENDAR', 'VTIMEZONE', 'STANDARD']);
        timezones[timezones.length - 1]!.standards.push(new Map());
      } else if (valuePart === 'VEVENT') {
        expect(stack).toEqual(['VCALENDAR', 'VEVENT']);
        events.push(new Map());
      } else {
        expect(stack).toEqual(['VCALENDAR']);
      }
      continue;
    }

    if (keyPart === 'END') {
      const top = stack.pop();
      expect(top).toBe(valuePart);
      continue;
    }

    const currentComponent = stack[stack.length - 1];
    if (currentComponent === 'VCALENDAR') {
      calendarProps.set(keyPart, valuePart);
    } else if (currentComponent === 'VTIMEZONE') {
      timezones[timezones.length - 1]!.props.set(keyPart, valuePart);
    } else if (currentComponent === 'STANDARD') {
      const tz = timezones[timezones.length - 1]!;
      tz.standards[tz.standards.length - 1]!.set(keyPart, valuePart);
    } else if (currentComponent === 'VEVENT') {
      events[events.length - 1]!.set(keyPart, valuePart);
    }
  }

  expect(stack).toEqual([]);
  return { rawLines, unfoldedLines, calendarProps, timezones, events };
}

describe('ICalendarGeneratorService (RF-EVT-14, RFC 5545, PR-3.9)', () => {
  const fixedClock = () => new Date('2026-11-15T15:00:00.000Z');

  it('generates valid RFC 5545 structure with VTIMEZONE America/Bogota, exact timezone conversion, and STATUS:CONFIRMED', () => {
    const service = new ICalendarGeneratorService({
      clock: fixedClock,
      defaultOrganizerEmail: 'eventos@campus.test',
    });

    const ics = service.generateIcs({
      id: '11111111-1111-4111-8111-111111111111',
      title: 'Hackathon ECI 2026',
      description: 'Maratón de desarrollo de software\nReglas y detalles en web',
      location: 'Bloque A - A-201',
      startTime: new Date('2026-11-20T10:00:00.000Z'), // 05:00:00 America/Bogota
      endTime: new Date('2026-11-21T02:30:00.000Z'), // 21:30:00 on 2026-11-20 in America/Bogota (crosses UTC midnight)
      status: 'PUBLICADO',
      sequence: 0,
      organizerName: 'Semillero Algoritmia',
      organizerEmail: 'algoritmia@escuelaing.edu.co',
      url: 'https://ecimycampus.escuelaing.edu.co/events/11111111-1111-4111-8111-111111111111',
    });

    const parsed = parseAndValidateRfc5545(ics);

    expect(parsed.calendarProps.get('VERSION')).toBe('2.0');
    expect(parsed.calendarProps.get('CALSCALE')).toBe('GREGORIAN');
    expect(parsed.calendarProps.get('METHOD')).toBe('PUBLISH');
    expect(parsed.calendarProps.get('PRODID')).toBeDefined();

    expect(parsed.timezones).toHaveLength(1);
    expect(parsed.timezones[0]!.props.get('TZID')).toBe('America/Bogota');
    expect(parsed.timezones[0]!.standards).toHaveLength(1);
    expect(parsed.timezones[0]!.standards[0]!.get('TZOFFSETFROM')).toBe('-0500');
    expect(parsed.timezones[0]!.standards[0]!.get('TZOFFSETTO')).toBe('-0500');
    expect(parsed.timezones[0]!.standards[0]!.get('TZNAME')).toBe('COT');
    expect(parsed.timezones[0]!.standards[0]!.get('DTSTART')).toBe('19700101T000000');

    expect(parsed.events).toHaveLength(1);
    const evt = parsed.events[0]!;
    expect(evt.get('UID')).toBe('11111111-1111-4111-8111-111111111111@ecimycampus.escuelaing.edu.co');
    expect(evt.get('DTSTAMP')).toBe('20261115T150000Z');
    // Crucial RFC 5545 check: zoned local timestamps MUST NOT end with Z and must reflect America/Bogota
    expect(evt.get('DTSTART;TZID=America/Bogota')).toBe('20261120T050000');
    expect(evt.get('DTEND;TZID=America/Bogota')).toBe('20261120T213000');
    expect(evt.get('SUMMARY')).toBe('Hackathon ECI 2026');
    expect(unescapeIcalText(evt.get('DESCRIPTION')!)).toBe(
      'Maratón de desarrollo de software\nReglas y detalles en web',
    );
    expect(evt.get('LOCATION')).toBe('Bloque A - A-201');
    expect(evt.get('ORGANIZER;CN=Semillero Algoritmia')).toBe('mailto:algoritmia@escuelaing.edu.co');
    expect(evt.get('STATUS')).toBe('CONFIRMED');
    expect(evt.get('SEQUENCE')).toBe('0');
  });

  it('produces exact same DTSTART/DTEND in America/Bogota under TZ=UTC, TZ=Europe/Berlin, and TZ=America/Los_Angeles', () => {
    const backendRoot = path.resolve(__dirname, '..', '..', '..');
    const tsxCli = path.join(backendRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const script = `
      import { ICalendarGeneratorService } from './src/modules/events/adapters/impl/ical-generator.adapter';
      const gen = new ICalendarGeneratorService({ clock: () => new Date('2026-11-15T12:00:00.000Z') });
      const ics = gen.generateIcs({
        id: '11111111-1111-4111-8111-111111111111',
        title: 'Conferencia Nocturna',
        description: 'Validación multi-TZ',
        location: 'Salón 101',
        startTime: new Date('2026-12-01T00:30:00.000Z'),
        endTime: new Date('2026-12-01T04:45:00.000Z'),
      });
      process.stdout.write(ics);
    `;

    const outputs = ['UTC', 'Europe/Berlin', 'America/Los_Angeles', 'America/Bogota'].map((tz) =>
      execFileSync(process.execPath, [tsxCli, '-e', script], {
        cwd: backendRoot,
        env: { ...process.env, TZ: tz },
        encoding: 'utf8',
      }),
    );

    const parsedFirst = parseAndValidateRfc5545(outputs[0]!);
    expect(parsedFirst.events[0]!.get('DTSTART;TZID=America/Bogota')).toBe('20261130T193000');
    expect(parsedFirst.events[0]!.get('DTEND;TZID=America/Bogota')).toBe('20261130T234500');

    for (const ics of outputs.slice(1)) {
      expect(ics).toBe(outputs[0]);
    }
  });

  it('emits STATUS:CANCELLED when event is cancelled and preserves STATUS:CONFIRMED in other states', () => {
    const service = new ICalendarGeneratorService({ clock: fixedClock });

    const cancelledIcs = service.generateIcs({
      id: '22222222-2222-4222-8222-222222222222',
      title: 'Seminario Suspendido',
      description: 'Cancelado por mantenimiento',
      location: 'Bloque B - 102',
      startTime: new Date('2026-12-10T14:00:00.000Z'),
      endTime: new Date('2026-12-10T16:00:00.000Z'),
      status: 'CANCELADO',
      sequence: 2,
      lastModified: new Date('2026-12-09T18:15:00.000Z'),
    });

    const parsedCancelled = parseAndValidateRfc5545(cancelledIcs);
    expect(parsedCancelled.events[0]!.get('STATUS')).toBe('CANCELLED');
    expect(parsedCancelled.events[0]!.get('SEQUENCE')).toBe('2');
    expect(parsedCancelled.events[0]!.get('LAST-MODIFIED')).toBe('20261209T181500Z');

    const cancelledEn = service.generateIcs({
      id: '22222222-2222-4222-8222-222222222223',
      title: 'Cancelled En',
      description: 'Cancelled variant',
      location: 'Auditorio',
      startTime: new Date('2026-12-10T14:00:00.000Z'),
      endTime: new Date('2026-12-10T16:00:00.000Z'),
      status: 'CANCELLED',
    });
    expect(parseAndValidateRfc5545(cancelledEn).events[0]!.get('STATUS')).toBe('CANCELLED');
  });

  it('uses configurable address, email, and domain without inventing institutional data when missing', () => {
    const bareService = new ICalendarGeneratorService({ clock: fixedClock });
    const bareIcs = bareService.generateIcs({
      id: '33333333-3333-4333-8333-333333333333',
      title: 'Charla Abierta',
      description: 'Sin configuración global',
      location: 'Bloque C - Salón 204',
      startTime: new Date('2026-12-12T15:00:00.000Z'),
      endTime: new Date('2026-12-12T17:00:00.000Z'),
    });

    const parsedBare = parseAndValidateRfc5545(bareIcs);
    expect(parsedBare.events[0]!.get('LOCATION')).toBe('Bloque C - Salón 204');
    expect(bareIcs).not.toContain('eventos@escuelaing.edu.co');
    expect(bareIcs).not.toContain('escuelaing.edu.co');
    expect(bareIcs).not.toContain('Autopista');
    expect([...parsedBare.events[0]!.keys()].some((k) => k.startsWith('ORGANIZER'))).toBe(false);
    expect(parsedBare.events[0]!.get('UID')).toBe('33333333-3333-4333-8333-333333333333@ecimycampus.local');

    const configuredService = new ICalendarGeneratorService({
      clock: fixedClock,
      defaultAddress: 'Avenida Siempre Viva # 100-20, Sede Norte',
      defaultOrganizerEmail: 'agenda@mi-campus.example',
      publicWebUrl: 'https://campus.mi-dominio.example',
    });

    const inPersonIcs = configuredService.generateIcs({
      id: '44444444-4444-4444-8444-444444444444',
      title: 'Taller Presencial',
      description: 'Con dirección institucional configurada',
      location: 'Edificio I - Laboratorio 3',
      modality: 'PRESENCIAL',
      startTime: new Date('2026-12-12T15:00:00.000Z'),
      endTime: new Date('2026-12-12T17:00:00.000Z'),
      organizerName: 'Comité; Académico: 2026',
    });
    const parsedInPerson = parseAndValidateRfc5545(inPersonIcs);
    expect(unescapeIcalText(parsedInPerson.events[0]!.get('LOCATION')!)).toBe(
      'Edificio I - Laboratorio 3, Avenida Siempre Viva # 100-20, Sede Norte',
    );
    expect(parsedInPerson.events[0]!.get('ORGANIZER;CN="Comité; Académico: 2026"')).toBe(
      'mailto:agenda@mi-campus.example',
    );
    expect(parsedInPerson.events[0]!.get('UID')).toBe(
      '44444444-4444-4444-8444-444444444444@campus.mi-dominio.example',
    );

    const virtualIcs = configuredService.generateIcs({
      id: '55555555-5555-4555-8555-555555555555',
      title: 'Webinar Virtual',
      description: 'Solo en línea',
      location: 'Sala Virtual Teams',
      modality: 'VIRTUAL',
      startTime: new Date('2026-12-12T15:00:00.000Z'),
      endTime: new Date('2026-12-12T17:00:00.000Z'),
    });
    const parsedVirtual = parseAndValidateRfc5545(virtualIcs);
    expect(parsedVirtual.events[0]!.get('LOCATION')).toBe('Sala Virtual Teams');
  });

  it('escapes RFC 5545 special characters, neutralizes CRLF injection, and folds UTF-8 lines <= 75 octets', () => {
    const service = new ICalendarGeneratorService({ clock: fixedClock });
    const complexDescription =
      'Agenda larga con ñandú, programación; lógica, rutas C:\\eventos\\2026\r\nSegunda línea con acentos áéíóú y emojis 🎉🚀 para forzar folding de líneas más allá de 75 octetos UTF-8 sin romper caracteres multibyte.';

    const ics = service.generateIcs({
      id: '66666666-6666-4666-8666-666666666666',
      title: 'Simposio; Ciencia, Datos \\ IA\r\nEND:VEVENT\r\nBEGIN:VALARM',
      description: complexDescription,
      location: 'Bloque L, Piso 2; Auditorio\\Sur',
      startTime: new Date('2026-12-15T18:00:00.000Z'),
      endTime: new Date('2026-12-15T20:00:00.000Z'),
      url: 'javascript:alert(1)', // Unsafe URI must be omitted
    });

    const parsed = parseAndValidateRfc5545(ics);
    expect(parsed.events).toHaveLength(1);
    expect(unescapeIcalText(parsed.events[0]!.get('DESCRIPTION')!)).toBe(
      complexDescription.replace(/\r\n/g, '\n'),
    );
    expect(unescapeIcalText(parsed.events[0]!.get('SUMMARY')!)).toBe(
      'Simposio; Ciencia, Datos \\ IA\nEND:VEVENT\nBEGIN:VALARM',
    );
    expect(unescapeIcalText(parsed.events[0]!.get('LOCATION')!)).toBe('Bloque L, Piso 2; Auditorio\\Sur');
    expect(parsed.events[0]!.has('URL')).toBe(false);

    // Direct test on UTF-8 multi-byte boundary folding (<= 75 octets)
    const boundaryLine = `DESCRIPTION:${'á'.repeat(60)}🎉${'ñ'.repeat(30)}`;
    const folded = foldIcalLine(boundaryLine);
    const segments = folded.split('\r\n');
    expect(segments.length).toBeGreaterThan(1);
    for (const seg of segments) {
      expect(Buffer.byteLength(seg, 'utf8')).toBeLessThanOrEqual(75);
    }
    expect(segments[1]?.startsWith(' ')).toBe(true);
    expect(folded.replace(/\r\n /g, '')).toBe(boundaryLine);
  });

  it('explicitly rejects invalid or inverted dates', () => {
    const service = new ICalendarGeneratorService({ clock: fixedClock });
    expect(() =>
      service.generateIcs({
        id: '77777777-7777-4777-8777-777777777777',
        title: 'Inválido',
        description: 'Fecha inválida',
        location: 'Bloque A',
        startTime: new Date('invalid-date'),
        endTime: new Date('2026-12-15T20:00:00.000Z'),
      }),
    ).toThrow('Invalid calendar startTime');

    expect(() =>
      service.generateIcs({
        id: '77777777-7777-4777-8777-777777777777',
        title: 'Invertido',
        description: 'Fin anterior a inicio',
        location: 'Bloque A',
        startTime: new Date('2026-12-15T20:00:00.000Z'),
        endTime: new Date('2026-12-15T18:00:00.000Z'),
      }),
    ).toThrow('cannot precede startTime');
  });

  it('guarantees unique UID across distinct events, stability on regeneration, and rejects malformed uidDomain or event.id', () => {
    let tick = 0;
    const advancingService = new ICalendarGeneratorService({
      clock: () => new Date(Date.UTC(2026, 10, 1, 12, 0, tick++)),
      uidDomain: 'Campus.Test',
    });

    const firstEvent = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      title: 'Evento Uno',
      description: 'Primera descripción',
      location: 'Auditorio 1',
      startTime: new Date('2026-12-10T15:00:00.000Z'),
      endTime: new Date('2026-12-10T17:00:00.000Z'),
    };
    const secondEvent = {
      ...firstEvent,
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
    };

    const uidA1 = parseAndValidateRfc5545(advancingService.generateIcs(firstEvent)).events[0]!.get('UID');
    const uidA2 = parseAndValidateRfc5545(advancingService.generateIcs(firstEvent)).events[0]!.get('UID');
    const uidB = parseAndValidateRfc5545(advancingService.generateIcs(secondEvent)).events[0]!.get('UID');

    expect(uidA1).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1@campus.test');
    expect(uidA2).toBe(uidA1);
    expect(uidB).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2@campus.test');
    expect(uidB).not.toBe(uidA1);

    const invalidDomains = [
      '',
      '   ',
      '@campus.test',
      'campus.edu;PARAM=evil',
      'foo:bar',
      'user@evil.com',
      'not_a_domain',
      'evil.com\r\nX-INJECTED:1',
      'https://campus.test/path',
    ];
    for (const badDomain of invalidDomains) {
      expect(() => new ICalendarGeneratorService({ uidDomain: badDomain })).toThrow(
        'Invalid calendar uidDomain.',
      );
      expect(() =>
        advancingService.generateIcs({ ...firstEvent, uidDomain: badDomain }),
      ).toThrow('Invalid calendar uidDomain.');
    }

    const invalidIds = ['', '   ', 'evt@bad', 'evt;1', 'evt:1', 'evt/1', 'evt\r\nX-BAD:1'];
    for (const badId of invalidIds) {
      expect(() => advancingService.generateIcs({ ...firstEvent, id: badId })).toThrow(
        'Invalid calendar event id.',
      );
    }
  });

  it('extractCalendarEmailAddress normalizes display-name/plain email and rejects control characters', () => {
    expect(extractCalendarEmailAddress('ECI MyCampus <Eventos@Campus.Test>')).toBe(
      'Eventos@Campus.Test',
    );
    expect(extractCalendarEmailAddress('  plain@campus.test  ')).toBe('plain@campus.test');
    expect(extractCalendarEmailAddress('bad\r\n<x@y.co>')).toBeUndefined();
    expect(extractCalendarEmailAddress('not-an-email')).toBeUndefined();
    expect(extractCalendarEmailAddress(undefined)).toBeUndefined();
  });
});

describe('Independent RFC 5545 validation with ical.js (Mozilla)', () => {
  const fixedClock = () => new Date('2026-10-15T12:00:00.000Z');

  function parseWithIcalJs(ics: string) {
    const jcal = ICAL.parse(ics);
    const vcalendar = new ICAL.Component(jcal);
    expect(vcalendar.name).toBe('vcalendar');
    expect(vcalendar.getFirstPropertyValue('version')).toBe('2.0');
    expect(vcalendar.getFirstPropertyValue('calscale')).toBe('GREGORIAN');
    expect(vcalendar.getFirstPropertyValue('method')).toBe('PUBLISH');
    expect(vcalendar.getFirstPropertyValue('prodid')).toBe(
      '-//ECI MyCampus//Calendar Export 1.0//ES',
    );

    const vtimezoneComp = vcalendar.getFirstSubcomponent('vtimezone');
    expect(vtimezoneComp).toBeTruthy();
    const tzid = vtimezoneComp!.getFirstPropertyValue('tzid');
    expect(tzid).toBe('America/Bogota');

    const vtimezone = new ICAL.Timezone(vtimezoneComp!);
    const standard = vtimezoneComp!.getFirstSubcomponent('standard');
    expect(standard).toBeTruthy();
    expect(String(standard!.getFirstPropertyValue('dtstart'))).toBe('1970-01-01T00:00:00');
    expect(String(standard!.getFirstPropertyValue('tzoffsetfrom'))).toBe('-05:00');
    expect(String(standard!.getFirstPropertyValue('tzoffsetto'))).toBe('-05:00');
    expect(standard!.getFirstPropertyValue('tzname')).toBe('COT');

    const veventComp = vcalendar.getFirstSubcomponent('vevent');
    expect(veventComp).toBeTruthy();

    // Register VTIMEZONE on properties so ICAL.Time / ICAL.Event resolve America/Bogota -> UTC
    const dtStartProp = veventComp!.getFirstProperty('dtstart');
    const dtEndProp = veventComp!.getFirstProperty('dtend');
    expect(dtStartProp?.getParameter('tzid')).toBe('America/Bogota');
    expect(dtEndProp?.getParameter('tzid')).toBe('America/Bogota');

    const dtStartTime = dtStartProp!.getFirstValue() as ICAL.Time;
    const dtEndTime = dtEndProp!.getFirstValue() as ICAL.Time;
    dtStartTime.zone = vtimezone;
    dtEndTime.zone = vtimezone;

    const event = new ICAL.Event(veventComp!);
    return {
      vcalendar,
      vtimezoneComp: vtimezoneComp!,
      vtimezone,
      veventComp: veventComp!,
      event,
      dtStartTime,
      dtEndTime,
      organizerProp: veventComp!.getFirstProperty('organizer'),
    };
  }

  it('validates PUBLICADO event with VCALENDAR, VTIMEZONE America/Bogota, TZID, UID, ORGANIZER, and UTF-8 folding', () => {
    const service = new ICalendarGeneratorService({
      clock: fixedClock,
      defaultAddress: 'Avenida 123 # 45-67, Campus Central',
      defaultOrganizerEmail: 'agenda@campus.test',
      publicWebUrl: 'https://eventos.campus.test',
    });

    const longDescription =
      'Agenda con caracteres especiales: ñandú, programación; lógica, comas, barras C:\\eventos\\2026\n' +
      'Segunda línea extendida con tildes áéíóú y emojis 🎉🚀 diseñada específicamente para superar los 75 octetos UTF-8 y validar el plegado (folding) conforme a RFC 5545.';

    const startTime = new Date('2026-11-20T19:30:00.000Z'); // 14:30 America/Bogota
    const endTime = new Date('2026-11-20T22:15:00.000Z'); // 17:15 America/Bogota

    const ics = service.generateIcs({
      id: 'c1111111-1111-4111-8111-111111111111',
      title: 'Congreso; Ciencia, Datos \\ IA 2026',
      description: longDescription,
      location: 'Bloque B, Auditorio 201',
      modality: 'PRESENCIAL',
      startTime,
      endTime,
      status: 'CONFIRMED',
      sequence: 1,
      organizerName: 'Comité; Académico: Ingeniería',
      organizerEmail: 'decano@campus.test',
      url: 'https://eventos.campus.test/eventos/c1111111-1111-4111-8111-111111111111',
    });

    // Ensure lines were physically folded in raw payload before handing to ical.js
    const rawLines = ics.split('\r\n');
    expect(rawLines.some((line) => line.startsWith(' '))).toBe(true);

    const parsed = parseWithIcalJs(ics);
    expect(parsed.vtimezone.tzid).toBe('America/Bogota');
    expect(parsed.event.uid).toBe('c1111111-1111-4111-8111-111111111111@eventos.campus.test');
    expect(parsed.event.summary).toBe('Congreso; Ciencia, Datos \\ IA 2026');
    expect(parsed.event.description).toBe(longDescription);
    expect(parsed.event.location).toBe(
      'Bloque B, Auditorio 201, Avenida 123 # 45-67, Campus Central',
    );
    expect(parsed.veventComp.getFirstPropertyValue('status')).toBe('CONFIRMED');
    expect(parsed.event.sequence).toBe(1);
    expect(parsed.organizerProp?.getFirstValue()).toBe('mailto:decano@campus.test');
    expect(parsed.organizerProp?.getParameter('cn')).toBe('Comité; Académico: Ingeniería');

    expect(parsed.dtStartTime.toString()).toBe('2026-11-20T14:30:00');
    expect(parsed.dtEndTime.toString()).toBe('2026-11-20T17:15:00');
    expect(parsed.dtStartTime.toJSDate().toISOString()).toBe(startTime.toISOString());
    expect(parsed.dtEndTime.toJSDate().toISOString()).toBe(endTime.toISOString());
  });

  it('validates CANCELADO event (STATUS:CANCELLED) with SEQUENCE, TZID America/Bogota, UID, ORGANIZER, and escaped text', () => {
    const service = new ICalendarGeneratorService({
      clock: fixedClock,
      defaultOrganizerEmail: 'eventos@campus.test',
      uidDomain: 'eventos.campus.test',
    });

    const startTime = new Date('2026-11-21T02:30:00.000Z'); // 21:30 previous day in Bogota (Nov 20)
    const endTime = new Date('2026-11-21T04:00:00.000Z'); // 23:00 in Bogota (Nov 20)
    const cancelledDescription =
      'Motivo de cancelación: ajuste en logística; reprogramación pendiente.\nConsultas\\soporte en correo oficial.';

    const ics = service.generateIcs({
      id: 'd2222222-2222-4222-8222-222222222222',
      title: 'Charla; Cancelada, Prueba\\Escapado',
      description: cancelledDescription,
      location: 'Bloque A; Salón 101, Piso 1',
      startTime,
      endTime,
      status: 'CANCELLED',
      sequence: 2,
      organizerName: 'Organizador Principal',
    });

    const parsed = parseWithIcalJs(ics);
    expect(parsed.veventComp.getFirstPropertyValue('status')).toBe('CANCELLED');
    expect(parsed.event.sequence).toBe(2);
    expect(parsed.event.uid).toBe('d2222222-2222-4222-8222-222222222222@eventos.campus.test');
    expect(parsed.event.summary).toBe('Charla; Cancelada, Prueba\\Escapado');
    expect(parsed.event.description).toBe(cancelledDescription);
    expect(parsed.event.location).toBe('Bloque A; Salón 101, Piso 1');
    expect(parsed.organizerProp?.getFirstValue()).toBe('mailto:eventos@campus.test');
    expect(parsed.organizerProp?.getParameter('cn')).toBe('Organizador Principal');

    expect(parsed.dtStartTime.toString()).toBe('2026-11-20T21:30:00');
    expect(parsed.dtEndTime.toString()).toBe('2026-11-20T23:00:00');
    expect(parsed.dtStartTime.toJSDate().toISOString()).toBe(startTime.toISOString());
    expect(parsed.dtEndTime.toJSDate().toISOString()).toBe(endTime.toISOString());
  });
});

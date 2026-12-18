import { Prisma, type PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/config/env';
import { buildApp } from '../../src/app';
import { createEventsModule, type ICalendarGenerator } from '../../src/modules/events';

const EVENT_ID = '99999999-9999-4999-8999-999999999999';
const STUDENT_ID = '11111111-1111-4111-8111-111111111111';

const sampleEventRow = {
  id: EVENT_ID,
  title: 'Seminario de Configuración DI',
  description: 'Validación de propagation desde container y module',
  category: 'ACADEMICO',
  facultyId: null,
  organizerId: 'org-1',
  organizerName: 'Decanatura de Sistemas',
  buildingId: 'BLQ-C',
  specificLocation: 'Auditorio 101',
  startTime: new Date('2026-11-20T19:00:00.000Z'),
  endTime: new Date('2026-11-20T21:00:00.000Z'),
  originalEndTime: null,
  status: 'PUBLICADO',
  accessType: 'LIBRE',
  price: new Prisma.Decimal('0.00'),
  isPublic: true,
  requiresRegistration: false,
  maxCapacity: null,
  availableCapacity: null,
  imageUrl: null,
  tags: ['arquitectura'],
  modality: 'PRESENCIAL',
  paymentInstructions: null,
  isFeatured: false,
  stateVersion: 1,
  pendingRescheduleNotice: false,
  rejectionReason: null,
  cancellationReason: null,
  createdAt: new Date('2026-10-01T12:00:00.000Z'),
  updatedAt: new Date('2026-10-01T12:00:00.000Z'),
};

function createFakePrisma(): PrismaClient {
  return {
    $transaction: vi.fn(),
    $disconnect: vi.fn().mockResolvedValue(undefined),
    user: {
      findUnique: vi.fn().mockResolvedValue({
        id: STUDENT_ID,
        isActive: true,
        tokenVersion: 0,
        affiliation: 'ESTUDIANTE',
        capabilities: [],
      }),
    },
    event: {
      findUnique: vi.fn().mockResolvedValue(sampleEventRow),
    },
  } as unknown as PrismaClient;
}

let activePrisma = createFakePrisma();

vi.mock('../../src/shared/database/prisma', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/database/prisma')>();
  return {
    ...actual,
    createPrismaClient: vi.fn(() => activePrisma),
  };
});

import { buildContainer } from '../../src/container';

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: 'test',
    port: 0,
    databaseUrl: 'postgresql://app:pass@localhost:6432/db?pgbouncer=true',
    jwtSecret: 'test_secret_with_more_than_16_chars',
    qrHmacSecret: 'test_qr_hmac_secret_with_more_than_16_chars',
    corsOrigin: true,
    emailFrom: 'ECI MyCampus <agenda@campus.example.edu>',
    ...overrides,
  };
}

function signStudentToken(app: { jwt: { sign: (payload: Record<string, unknown>) => string } }): string {
  return app.jwt.sign({
    id: STUDENT_ID,
    email: 'student@campus.example.edu',
    fullName: 'Estudiante Test',
    role: 'ESTUDIANTE',
    tokenVersion: 0,
  });
}

function unfoldIcs(ics: string): string {
  return ics.replace(/\r\n /g, '');
}

describe('Calendar .ics config propagation in buildContainer and createEventsModule', () => {
  afterEach(() => {
    vi.clearAllMocks();
    activePrisma = createFakePrisma();
  });

  it('buildContainer propagates CAMPUS_ADDRESS, EMAIL_FROM, and PUBLIC_WEB_URL to .ics endpoint', async () => {
    const cfg = baseConfig({
      campusAddress: 'Km 13 Autopista Norte, Campus Principal',
      emailFrom: 'Agenda Campus <eventos@mi-eci.example.org>',
      publicWebUrl: 'https://eventos.mi-eci.example.org',
    });

    const app = await buildApp(cfg, (logger) => buildContainer(cfg, logger));
    try {
      const token = signStudentToken(app);
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/events/${EVENT_ID}/calendar.ics`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const unfolded = unfoldIcs(res.body);
      expect(unfolded).toContain(`UID:${EVENT_ID}@eventos.mi-eci.example.org`);
      expect(unfolded).toContain(
        'LOCATION:BLQ-C - Auditorio 101\\, Km 13 Autopista Norte\\, Campus Principal',
      );
      expect(unfolded).toContain(
        'ORGANIZER;CN=Decanatura de Sistemas:mailto:eventos@mi-eci.example.org',
      );
      expect(unfolded).toContain(`URL:https://eventos.mi-eci.example.org/eventos/${EVENT_ID}`);
    } finally {
      await app.close();
    }
  });

  it('buildContainer omits CAMPUS_ADDRESS and PUBLIC_WEB_URL without inventing values when unconfigured', async () => {
    const cfg = baseConfig({
      emailFrom: 'plain-sender@only-email.example',
      campusAddress: undefined,
      publicWebUrl: undefined,
    });

    const app = await buildApp(cfg, (logger) => buildContainer(cfg, logger));
    try {
      const token = signStudentToken(app);
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/events/${EVENT_ID}/calendar.ics`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const unfolded = unfoldIcs(res.body);
      expect(unfolded).toContain('LOCATION:BLQ-C - Auditorio 101\r\n');
      expect(unfolded).toContain(`UID:${EVENT_ID}@only-email.example`);
      expect(unfolded).toContain(
        'ORGANIZER;CN=Decanatura de Sistemas:mailto:plain-sender@only-email.example',
      );
      expect(unfolded).not.toContain('escuelaing');
      expect(unfolded).not.toContain('Autopista');
    } finally {
      await app.close();
    }
  });

  it('createEventsModule propagates configuration and does NOT replace an explicitly injected calendarGenerator', async () => {
    const cfg = baseConfig({
      campusAddress: 'Sede Alterna Carrera 7',
      emailFrom: 'Comunicaciones <com@campus.example.edu>',
      publicWebUrl: 'https://portal.campus.example.edu',
    });

    const appDefault = await buildApp(cfg, (logger) => ({
      modules: [
        createEventsModule({
          prisma: activePrisma,
          logger,
          emailFrom: cfg.emailFrom,
          campusAddress: cfg.campusAddress,
          publicWebUrl: cfg.publicWebUrl,
        }),
      ],
      dispose: async () => {},
    }));

    try {
      const token = signStudentToken(appDefault);
      const res = await appDefault.inject({
        method: 'GET',
        url: `/api/v1/events/${EVENT_ID}/calendar.ics`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const unfolded = unfoldIcs(res.body);
      expect(unfolded).toContain('LOCATION:BLQ-C - Auditorio 101\\, Sede Alterna Carrera 7');
      expect(unfolded).toContain('ORGANIZER;CN=Decanatura de Sistemas:mailto:com@campus.example.edu');
      expect(unfolded).toContain(`UID:${EVENT_ID}@portal.campus.example.edu`);
      expect(unfolded).toContain(`URL:https://portal.campus.example.edu/eventos/${EVENT_ID}`);
    } finally {
      await appDefault.close();
    }

    const customGenerator: ICalendarGenerator = {
      generateIcs: vi
        .fn()
        .mockReturnValue('BEGIN:VCALENDAR\r\nSUMMARY:InjectedGeneratorKept\r\nEND:VCALENDAR\r\n'),
    };
    const appInjected = await buildApp(cfg, (logger) => ({
      modules: [
        createEventsModule({
          prisma: activePrisma,
          logger,
          emailFrom: cfg.emailFrom,
          campusAddress: cfg.campusAddress,
          publicWebUrl: cfg.publicWebUrl,
          calendarGenerator: customGenerator,
        }),
      ],
      dispose: async () => {},
    }));

    try {
      const token = signStudentToken(appInjected);
      const res = await appInjected.inject({
        method: 'GET',
        url: `/api/v1/events/${EVENT_ID}/calendar.ics`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('SUMMARY:InjectedGeneratorKept');
      expect(customGenerator.generateIcs).toHaveBeenCalledTimes(1);
    } finally {
      await appInjected.close();
    }
  });

  it('createEventsModule uses ecimycampus.local fallback and omits ORGANIZER when optional vars or valid email are absent', async () => {
    const cfg = baseConfig({
      emailFrom: 'not-a-valid-email',
      campusAddress: undefined,
      publicWebUrl: undefined,
    });

    const appBare = await buildApp(cfg, (logger) => ({
      modules: [
        createEventsModule({
          prisma: activePrisma,
          logger,
          emailFrom: cfg.emailFrom,
          campusAddress: cfg.campusAddress,
          publicWebUrl: cfg.publicWebUrl,
        }),
      ],
      dispose: async () => {},
    }));

    try {
      const token = signStudentToken(appBare);
      const res = await appBare.inject({
        method: 'GET',
        url: `/api/v1/events/${EVENT_ID}/calendar.ics`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const unfolded = unfoldIcs(res.body);
      expect(unfolded).toContain(`UID:${EVENT_ID}@ecimycampus.local`);
      expect(unfolded).not.toContain('ORGANIZER');
      expect(unfolded).not.toContain('URL:');
    } finally {
      await appBare.close();
    }
  });
});

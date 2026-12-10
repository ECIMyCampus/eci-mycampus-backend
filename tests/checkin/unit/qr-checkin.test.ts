import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it } from 'vitest';
import { CheckinServiceImpl, type CheckinActor } from '../../../src/modules/checkin/services/checkin.service';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';

interface MockCheckinRegistration {
  id: string;
  eventId: string;
  userId: string;
  status: string;
  event: {
    id: string;
    title: string;
    organizerId: string;
    status: string;
    startTime: Date;
    endTime: Date;
    originalEndTime?: Date;
  };
}

interface MockAuditCreateInput {
  actorId: string;
  action: string;
  targetEntity: string;
  targetId: string;
  payload: Record<string, unknown>;
  ipAddress: string;
}

interface FakeCheckinPrisma {
  eventRegistration: {
    findUnique: (args: { where: { id: string } }) => Promise<MockCheckinRegistration | null>;
    updateMany: (args: {
      where: { id: string; status: string };
      data: { status: string };
    }) => Promise<{ count: number }>;
  };
  auditLog: {
    create: (args: { data: MockAuditCreateInput }) => Promise<MockAuditCreateInput & { id: string }>;
  };
  userProfile: {
    findUnique: () => Promise<{ fullName: string } | null>;
  };
  $transaction: <T>(callback: (tx: FakeCheckinPrisma) => Promise<T>) => Promise<T>;
}

describe('QR Check-in Service (MC-CHK-RF-01, MC-CHK-RF-02, D-21)', () => {
  let service: CheckinServiceImpl;
  let fakePrisma: FakeCheckinPrisma;
  let currentTime: Date;
  let onBeforeRead: (() => Promise<void>) | undefined;
  let state: {
    regStatus: string;
    eventStatus: string;
    startTime: Date;
    endTime: Date;
    originalEndTime: Date;
  };
  let auditLogs: MockAuditCreateInput[];

  const REG_ID = '11111111-1111-4111-8111-111111111111';
  const EVENT_ID = '22222222-2222-4222-8222-222222222222';
  const USER_ID = 'user-student-1';
  const ORGANIZER_ID = 'org-docente-1';

  const organizerActor: CheckinActor = { id: ORGANIZER_ID, permissions: ['PUBLICADOR'] };
  const approverActor: CheckinActor = { id: 'approver-1', permissions: ['APROBADOR'] };
  const adminOnlyActor: CheckinActor = { id: 'admin-1', permissions: ['ADMINISTRADOR'] };
  const publisherActor: CheckinActor = { id: 'pub-other', permissions: ['PUBLICADOR'] };
  const studentActor: CheckinActor = { id: 'student-other', permissions: [] };

  beforeEach(() => {
    currentTime = new Date('2026-12-10T15:00:00.000Z');
    onBeforeRead = undefined;
    state = {
      regStatus: 'CONFIRMADA',
      eventStatus: 'PUBLICADO',
      startTime: new Date('2026-12-10T15:00:00.000Z'),
      endTime: new Date('2026-12-10T17:00:00.000Z'),
      originalEndTime: new Date('2026-12-10T17:00:00.000Z'),
    };
    auditLogs = [];

    fakePrisma = {
      eventRegistration: {
        findUnique: async ({ where }) => {
          if (onBeforeRead) {
            await onBeforeRead();
          }
          if (where.id !== REG_ID) return null;
          return {
            id: REG_ID,
            eventId: EVENT_ID,
            userId: USER_ID,
            status: state.regStatus,
            event: {
              id: EVENT_ID,
              title: 'Conferencia IA',
              organizerId: ORGANIZER_ID,
              status: state.eventStatus,
              startTime: state.startTime,
              endTime: state.endTime,
              originalEndTime: state.originalEndTime,
            },
          };
        },
        updateMany: async ({ where, data }) => {
          if (where.id === REG_ID && state.regStatus === where.status) {
            state.regStatus = data.status;
            return { count: 1 };
          }
          return { count: 0 };
        },
      },
      auditLog: {
        create: async ({ data }) => {
          auditLogs.push(data);
          return { id: `audit-${auditLogs.length}`, ...data };
        },
      },
      userProfile: {
        findUnique: async () => ({ fullName: 'Ana García' }),
      },
      $transaction: async <T>(callback: (tx: FakeCheckinPrisma) => Promise<T>) => callback(fakePrisma),
    };

    service = new CheckinServiceImpl(
      fakePrisma as unknown as PrismaClient,
      'test-secret-key-for-qr-verification',
      () => currentTime,
    );
  });

  it('rechaza inicializar el servicio sin secreto HMAC válido', () => {
    expect(() => new CheckinServiceImpl(fakePrisma as unknown as PrismaClient, '')).toThrow('secreto HMAC');
    expect(() => new CheckinServiceImpl(fakePrisma as unknown as PrismaClient, 'corto')).toThrow('secreto HMAC');
  });

  describe('generateCredential (MC-CHK-RF-01)', () => {
    it('emite credencial con firma HMAC-SHA256 y vigencia dinámica hasta +4h', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      expect(cred.registrationId).toBe(REG_ID);
      expect(cred.eventId).toBe(EVENT_ID);
      expect(cred.qrPayload).toContain('ECI-QR:');
      expect(cred.token.split(':')).toHaveLength(5);
      expect(cred.expiresAt).toBe(new Date(state.endTime.getTime() + 4 * 60 * 60 * 1000).toISOString());
    });

    it('permite lectura posterior de credencial si la inscripción ya está en ASISTIO', async () => {
      state.regStatus = 'ASISTIO';
      const cred = await service.generateCredential(REG_ID, USER_ID);
      expect(cred.registrationId).toBe(REG_ID);
    });

    it('responde 404 anti-IDOR si el solicitante no es el titular (ni siquiera con roles elevados)', async () => {
      await expect(service.generateCredential(REG_ID, 'otro-usuario')).rejects.toThrow(
        ResourceNotFoundException,
      );
      await expect(service.generateCredential(REG_ID, adminOnlyActor.id)).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('lanza ResourceNotFoundException si la inscripción no existe', async () => {
      await expect(service.generateCredential('inexistente', USER_ID)).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('rechaza con ConflictException (409) inscripciones CANCELADA o eventos CANCELADO', async () => {
      state.regStatus = 'CANCELADA';
      await expect(service.generateCredential(REG_ID, USER_ID)).rejects.toThrow(ConflictException);

      state.regStatus = 'CONFIRMADA';
      state.eventStatus = 'CANCELADO';
      await expect(service.generateCredential(REG_ID, USER_ID)).rejects.toThrow(ConflictException);
    });
  });

  describe('scanAndCheckin (MC-CHK-RF-02)', () => {
    it('permite al organizador validar token genuino en ventana activa y audita sin PII', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      const start = performance.now();
      const res = await service.scanAndCheckin(cred.token, organizerActor, '127.0.0.1');
      const duration = performance.now() - start;

      expect(duration).toBeLessThan(50);
      expect(res.status).toBe('ASISTIO');
      expect(res.attendeeName).toBe('Ana García');
      expect(res.eventTitle).toBe('Conferencia IA');
      expect(auditLogs).toHaveLength(1);
      expect(auditLogs[0]).toMatchObject({
        actorId: ORGANIZER_ID,
        action: 'CHECKIN_SCANNED',
        targetEntity: 'EventRegistration',
        targetId: REG_ID,
        ipAddress: '127.0.0.1',
        payload: {
          eventId: EVENT_ID,
          previousStatus: 'CONFIRMADA',
          newStatus: 'ASISTIO',
        },
      });
      const serializedAudit = JSON.stringify(auditLogs[0]);
      expect(serializedAudit).not.toContain('Ana García');
      expect(serializedAudit).not.toContain(USER_ID);
      expect(serializedAudit).not.toContain(cred.token);
    });

    it('usa ipAddress "internal" por defecto cuando el escaneo no recibe IP y admite APROBADOR', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      const res = await service.scanAndCheckin(cred.token, approverActor);
      expect(res.status).toBe('ASISTIO');
      expect(auditLogs).toHaveLength(1);
      expect(auditLogs[0].actorId).toBe(approverActor.id);
      expect(auditLogs[0].ipAddress).toBe('internal');
    });

    it('rechaza con ForbiddenException (403) a ADMINISTRADOR puro, PUBLICADOR ajeno y ESTUDIANTE', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      await expect(service.scanAndCheckin(cred.token, adminOnlyActor)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(service.scanAndCheckin(cred.token, publisherActor)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(service.scanAndCheckin(cred.token, studentActor)).rejects.toThrow(
        ForbiddenException,
      );
      expect(state.regStatus).toBe('CONFIRMADA');
      expect(auditLogs).toHaveLength(0);
    });

    it('aplica fronteras exactas de la ventana [-1 h, +4 h] al milisegundo y rechaza credenciales expiradas', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);
      const exactOneHourBefore = state.startTime.getTime() - 60 * 60 * 1000;
      const exactFourHoursAfter = state.endTime.getTime() + 4 * 60 * 60 * 1000;

      // 1 ms antes del límite inferior (-1 h) -> 409 ConflictException
      currentTime = new Date(exactOneHourBefore - 1);
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        ConflictException,
      );

      // Exactamente 1 h antes del inicio -> permitido
      currentTime = new Date(exactOneHourBefore);
      expect((await service.scanAndCheckin(cred.token, organizerActor)).status).toBe('ASISTIO');

      // Exactamente al finalizar el evento -> permitido
      state.regStatus = 'CONFIRMADA';
      currentTime = new Date(state.endTime.getTime());
      expect((await service.scanAndCheckin(cred.token, organizerActor)).status).toBe('ASISTIO');

      // Exactamente 4 h después de finalizar -> permitido
      state.regStatus = 'CONFIRMADA';
      currentTime = new Date(exactFourHoursAfter);
      expect((await service.scanAndCheckin(cred.token, organizerActor)).status).toBe('ASISTIO');

      // 1 ms después del límite de 4 h -> 422 BusinessRuleException
      state.regStatus = 'CONFIRMADA';
      currentTime = new Date(exactFourHoursAfter + 1);
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        BusinessRuleException,
      );

      // MC-RN-050: si el evento extiende su hora de fin (+2h) preservando originalEndTime, la credencial previa se extiende dinámicamente hasta newEndTime + 4h
      state.endTime = new Date(state.originalEndTime.getTime() + 2 * 60 * 60 * 1000);
      state.regStatus = 'CONFIRMADA';
      currentTime = new Date(new Date(cred.expiresAt).getTime() + 1);
      expect((await service.scanAndCheckin(cred.token, organizerActor)).status).toBe('ASISTIO');

      // Re-emisión recalcula expiración contra el nuevo endTime + 4h
      state.regStatus = 'CONFIRMADA';
      const renewedCred = await service.generateCredential(REG_ID, USER_ID);
      expect(new Date(renewedCred.expiresAt).getTime()).toBe(state.endTime.getTime() + 4 * 60 * 60 * 1000);

      // Exactamente hasta newEndTime + 4h sigue siendo válido; 1 ms después se rechaza con 422
      currentTime = new Date(state.endTime.getTime() + 4 * 60 * 60 * 1000);
      expect((await service.scanAndCheckin(cred.token, organizerActor)).status).toBe('ASISTIO');

      state.regStatus = 'CONFIRMADA';
      currentTime = new Date(state.endTime.getTime() + 4 * 60 * 60 * 1000 + 1);
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        BusinessRuleException,
      );
    });

    it('rechaza con ConflictException (409) si el evento está CANCELADO o no PUBLICADO', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);
      state.eventStatus = 'CANCELADO';

      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        ConflictException,
      );
    });

    it('rechaza token con firma adulterada con BadRequestException', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);
      const tampered = cred.token.slice(0, -5) + 'abcde';

      await expect(service.scanAndCheckin(tampered, organizerActor)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rechaza con ConflictException (409) reutilización, cancelación y carrera concurrente real sobre updateMany', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      state.regStatus = 'CANCELADA';
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        ConflictException,
      );

      state.regStatus = 'ASISTIO';
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        ConflictException,
      );

      // Barrera de concurrencia: obliga a ambas lecturas a observar CONFIRMADA antes de ejecutar updateMany.
      state.regStatus = 'CONFIRMADA';
      let arrived = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      onBeforeRead = async () => {
        arrived += 1;
        if (arrived === 2) {
          releaseBarrier();
        }
        await barrier;
      };

      const [first, second] = await Promise.allSettled([
        service.scanAndCheckin(cred.token, organizerActor, '10.1.0.1'),
        service.scanAndCheckin(cred.token, approverActor, '10.1.0.2'),
      ]);

      const fulfilled = [first, second].filter((r) => r.status === 'fulfilled');
      const rejected = [first, second].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(ConflictException);
      expect(auditLogs).toHaveLength(1);
    });
  });
});

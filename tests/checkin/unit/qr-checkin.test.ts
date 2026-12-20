import { beforeEach, describe, expect, it } from 'vitest';
import {
  CheckinServiceImpl,
  type CheckinActor,
  type ICheckinRepository,
} from '../../../src/modules/checkin';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';

interface MockAuditCreateInput {
  actorId: string;
  action: string;
  targetEntity: string;
  targetId: string;
  payload: Record<string, unknown>;
  ipAddress: string;
}

describe('QR Check-in Service (MC-CHK-RF-01, MC-CHK-RF-02, D-21)', () => {
  let service: CheckinServiceImpl;
  let mockRepository: ICheckinRepository;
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

    mockRepository = {
      findRegistrationWithEventById: async (registrationId) => {
        if (onBeforeRead) {
          await onBeforeRead();
        }
        if (registrationId !== REG_ID) return null;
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
      markAttendanceWithAudit: async ({ registrationId, eventId, actorId, previousStatus, ipAddress }) => {
        if (registrationId !== REG_ID || state.regStatus !== previousStatus) {
          return false;
        }
        state.regStatus = 'ASISTIO';
        auditLogs.push({
          actorId,
          action: 'CHECKIN_SCANNED',
          targetEntity: 'EventRegistration',
          targetId: registrationId,
          payload: {
            eventId,
            previousStatus,
            newStatus: 'ASISTIO',
          },
          ipAddress,
        });
        return true;
      },
      findAttendeeFullName: async () => 'Ana García',
    };

    service = new CheckinServiceImpl(
      mockRepository,
      'test-secret-key-for-qr-verification',
      () => currentTime,
    );
  });

  it('rejects initializing service without a valid HMAC secret', () => {
    expect(() => new CheckinServiceImpl(mockRepository, '')).toThrow('HMAC secret');
    expect(() => new CheckinServiceImpl(mockRepository, 'corto')).toThrow('HMAC secret');
  });

  describe('generateCredential (MC-CHK-RF-01)', () => {
    it('issues an HMAC-SHA256 signed credential valid up to +4h', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      expect(cred.registrationId).toBe(REG_ID);
      expect(cred.eventId).toBe(EVENT_ID);
      expect(cred.qrPayload).toContain('ECI-QR:');
      expect(cred.token.split(':')).toHaveLength(5);
      expect(cred.expiresAt).toBe(new Date(state.endTime.getTime() + 4 * 60 * 60 * 1000).toISOString());
    });

    it('allows reading the credential later if the registration is already ASISTIO', async () => {
      state.regStatus = 'ASISTIO';
      const cred = await service.generateCredential(REG_ID, USER_ID);
      expect(cred.registrationId).toBe(REG_ID);
    });

    it('returns 404 anti-IDOR when the requester is not the holder (even with elevated roles)', async () => {
      await expect(service.generateCredential(REG_ID, 'otro-usuario')).rejects.toThrow(
        ResourceNotFoundException,
      );
      await expect(service.generateCredential(REG_ID, adminOnlyActor.id)).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('throws ResourceNotFoundException when the registration does not exist', async () => {
      await expect(service.generateCredential('inexistente', USER_ID)).rejects.toThrow(
        ResourceNotFoundException,
      );
    });

    it('rejects CANCELADA registrations or CANCELADO events with ConflictException (409)', async () => {
      state.regStatus = 'CANCELADA';
      await expect(service.generateCredential(REG_ID, USER_ID)).rejects.toThrow(ConflictException);

      state.regStatus = 'CONFIRMADA';
      state.eventStatus = 'CANCELADO';
      await expect(service.generateCredential(REG_ID, USER_ID)).rejects.toThrow(ConflictException);
    });
  });

  describe('scanAndCheckin (MC-CHK-RF-02)', () => {
    it('allows organizer to validate a genuine token in the active window and logs audit without PII', async () => {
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

    it('defaults ipAddress to "internal" when omitted on scan and allows APROBADOR', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      const res = await service.scanAndCheckin(cred.token, approverActor);
      expect(res.status).toBe('ASISTIO');
      expect(auditLogs).toHaveLength(1);
      expect(auditLogs[0].actorId).toBe(approverActor.id);
      expect(auditLogs[0].ipAddress).toBe('internal');
    });

    it('rejects pure ADMINISTRADOR, external PUBLICADOR, and ESTUDIANTE with ForbiddenException (403)', async () => {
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

    it('enforces exact [-1 h, +4 h] window boundaries to the millisecond and rejects expired credentials', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);
      const exactOneHourBefore = state.startTime.getTime() - 60 * 60 * 1000;
      const exactFourHoursAfter = state.endTime.getTime() + 4 * 60 * 60 * 1000;

      // 1 ms before lower bound (-1 h) -> 409 ConflictException
      currentTime = new Date(exactOneHourBefore - 1);
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        ConflictException,
      );

      // Exactly 1 h before start -> allowed
      currentTime = new Date(exactOneHourBefore);
      expect((await service.scanAndCheckin(cred.token, organizerActor)).status).toBe('ASISTIO');

      // Exactly at event end -> allowed
      state.regStatus = 'CONFIRMADA';
      currentTime = new Date(state.endTime.getTime());
      expect((await service.scanAndCheckin(cred.token, organizerActor)).status).toBe('ASISTIO');

      // Exactly 4 h after end -> allowed
      state.regStatus = 'CONFIRMADA';
      currentTime = new Date(exactFourHoursAfter);
      expect((await service.scanAndCheckin(cred.token, organizerActor)).status).toBe('ASISTIO');

      // 1 ms after 4 h limit -> 422 BusinessRuleException
      state.regStatus = 'CONFIRMADA';
      currentTime = new Date(exactFourHoursAfter + 1);
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        BusinessRuleException,
      );

      // MC-RN-050: if event extends endTime (+2h) preserving originalEndTime, prior credential extends dynamically to newEndTime + 4h
      state.endTime = new Date(state.originalEndTime.getTime() + 2 * 60 * 60 * 1000);
      state.regStatus = 'CONFIRMADA';
      currentTime = new Date(new Date(cred.expiresAt).getTime() + 1);
      expect((await service.scanAndCheckin(cred.token, organizerActor)).status).toBe('ASISTIO');

      // Re-issuing recalculates expiration against new endTime + 4h
      state.regStatus = 'CONFIRMADA';
      const renewedCred = await service.generateCredential(REG_ID, USER_ID);
      expect(new Date(renewedCred.expiresAt).getTime()).toBe(state.endTime.getTime() + 4 * 60 * 60 * 1000);

      // Valid up to exact newEndTime + 4h; 1 ms later is rejected with 422
      currentTime = new Date(state.endTime.getTime() + 4 * 60 * 60 * 1000);
      expect((await service.scanAndCheckin(cred.token, organizerActor)).status).toBe('ASISTIO');

      state.regStatus = 'CONFIRMADA';
      currentTime = new Date(state.endTime.getTime() + 4 * 60 * 60 * 1000 + 1);
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        BusinessRuleException,
      );
    });

    it('rejects with ConflictException (409) when the event is CANCELADO or not PUBLICADO', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);
      state.eventStatus = 'CANCELADO';

      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        ConflictException,
      );
    });

    it('rejects token with tampered signature with BadRequestException', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);
      const tampered = cred.token.slice(0, -5) + 'abcde';

      await expect(service.scanAndCheckin(tampered, organizerActor)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects reuse, cancellation, and real concurrent race on updateMany with ConflictException (409)', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      state.regStatus = 'CANCELADA';
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        ConflictException,
      );

      state.regStatus = 'ASISTIO';
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        ConflictException,
      );

      // Concurrency barrier: forces both reads to observe CONFIRMADA before running updateMany.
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

    it('propagates repository errors without hiding persistence failures', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);
      const failingRepo: ICheckinRepository = {
        ...mockRepository,
        markAttendanceWithAudit: async () => {
          throw new Error('PostgreSQL serialization failure');
        },
      };
      const failingService = new CheckinServiceImpl(
        failingRepo,
        'test-secret-key-for-qr-verification',
        () => currentTime,
      );

      await expect(failingService.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        'PostgreSQL serialization failure',
      );
    });

    it('rejects diffusion URLs with specific MC-RN-061 message', async () => {
      await expect(
        service.scanAndCheckin('https://mycampus.escuelaing.edu.co/events/1234', organizerActor),
      ).rejects.toThrow('Código QR no corresponde a credencial de asistencia.');

      await expect(service.scanAndCheckin('/events/1234', organizerActor)).rejects.toThrow(
        'Código QR no corresponde a credencial de asistencia.',
      );
    });
  });
});

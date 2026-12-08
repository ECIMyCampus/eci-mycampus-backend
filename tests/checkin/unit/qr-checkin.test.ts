import { beforeEach, describe, expect, it } from 'vitest';
import { CheckinServiceImpl, type CheckinActor } from '../../../src/modules/checkin/services/checkin.service';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';

describe('QR Check-in Service (MC-CHK-RF-01, MC-CHK-RF-02, D-21)', () => {
  let service: CheckinServiceImpl;
  let fakePrisma: any;
  let currentTime: Date;
  let state: {
    regStatus: string;
    eventStatus: string;
    startTime: Date;
    endTime: Date;
  };
  let auditLogs: Array<Record<string, unknown>>;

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
    state = {
      regStatus: 'CONFIRMADA',
      eventStatus: 'PUBLICADO',
      startTime: new Date('2026-12-10T15:00:00.000Z'),
      endTime: new Date('2026-12-10T17:00:00.000Z'),
    };
    auditLogs = [];

    fakePrisma = {
      eventRegistration: {
        findUnique: async ({ where }: any) => {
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
            },
          };
        },
        updateMany: async ({ where, data }: any) => {
          if (where.id === REG_ID && state.regStatus === where.status) {
            state.regStatus = data.status;
            return { count: 1 };
          }
          return { count: 0 };
        },
      },
      auditLog: {
        create: async ({ data }: any) => {
          auditLogs.push(data);
          return { id: `audit-${auditLogs.length}`, ...data };
        },
      },
      userProfile: {
        findUnique: async () => ({ fullName: 'Ana García' }),
      },
      $transaction: async (callback: (tx: any) => Promise<unknown>) => callback(fakePrisma),
    };

    service = new CheckinServiceImpl(
      fakePrisma,
      'test-secret-key-for-qr-verification',
      () => currentTime,
    );
  });

  it('rechaza inicializar el servicio sin secreto HMAC válido', () => {
    expect(() => new CheckinServiceImpl(fakePrisma, '')).toThrow('secreto HMAC');
    expect(() => new CheckinServiceImpl(fakePrisma, 'corto')).toThrow('secreto HMAC');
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
      });
      expect(JSON.stringify(auditLogs[0])).not.toContain('Ana García');
      expect(JSON.stringify(auditLogs[0])).not.toContain(cred.token);
    });

    it('permite escanear a un usuario con capacidad APROBADOR aunque no sea organizador', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      const res = await service.scanAndCheckin(cred.token, approverActor);
      expect(res.status).toBe('ASISTIO');
      expect(auditLogs).toHaveLength(1);
      expect(auditLogs[0].actorId).toBe(approverActor.id);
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

    it('aplica exactamente la ventana de asistencia [-1 h, +4 h] alrededor del horario del evento', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      // -61 min antes de startTime -> 409 ConflictException
      currentTime = new Date(state.startTime.getTime() - 61 * 60 * 1000);
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        ConflictException,
      );

      // -59 min antes de startTime -> permitido
      currentTime = new Date(state.startTime.getTime() - 59 * 60 * 1000);
      const earlyOk = await service.scanAndCheckin(cred.token, organizerActor);
      expect(earlyOk.status).toBe('ASISTIO');

      // Reiniciar estado para probar borde superior (+3h59m permitido, +4h01m rechazado con 422)
      state.regStatus = 'CONFIRMADA';
      currentTime = new Date(state.endTime.getTime() + 4 * 60 * 60 * 1000 + 60 * 1000);
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        BusinessRuleException,
      );

      currentTime = new Date(state.endTime.getTime() + 3 * 60 * 60 * 1000 + 59 * 60 * 1000);
      const lateOk = await service.scanAndCheckin(cred.token, organizerActor);
      expect(lateOk.status).toBe('ASISTIO');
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

    it('rechaza con ConflictException (409) reutilización, cancelación o carrera concurrente de escaneo', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      state.regStatus = 'CANCELADA';
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        ConflictException,
      );

      state.regStatus = 'ASISTIO';
      await expect(service.scanAndCheckin(cred.token, organizerActor)).rejects.toThrow(
        ConflictException,
      );

      // Carrera concurrente: dos lecturas leen CONFIRMADA antes del updateMany atómico.
      state.regStatus = 'CONFIRMADA';
      const [first, second] = await Promise.allSettled([
        service.scanAndCheckin(cred.token, organizerActor),
        service.scanAndCheckin(cred.token, approverActor),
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

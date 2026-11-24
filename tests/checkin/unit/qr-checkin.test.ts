import { describe, expect, it, beforeEach } from 'vitest';
import { CheckinServiceImpl } from '../../../src/modules/checkin/services/checkin.service';
import { BadRequestException, ForbiddenException, ResourceNotFoundException } from '../../../src/shared/errors/app.exception';

describe('QR Check-in Service (RF-QRA-01, RF-QRA-02, RNF-REN-02)', () => {
  let service: CheckinServiceImpl;
  let fakePrisma: any;

  const REG_ID = '11111111-1111-4111-8111-111111111111';
  const EVENT_ID = '22222222-2222-4222-8222-222222222222';
  const USER_ID = 'user-student-1';
  const ORGANIZER_ID = 'org-docente-1';

  beforeEach(() => {
    fakePrisma = {
      eventRegistration: {
        findUnique: async ({ where }: any) => {
          if (where.id === REG_ID) {
            return {
              id: REG_ID,
              eventId: EVENT_ID,
              userId: USER_ID,
              status: 'CONFIRMADA',
              event: {
                id: EVENT_ID,
                title: 'Conferencia IA',
                organizerId: ORGANIZER_ID,
                endTime: new Date(Date.now() + 3600000),
              },
            };
          }
          return null;
        },
        update: async ({ data }: any) => {
          return { id: REG_ID, status: data.status };
        },
      },
      userProfile: {
        findUnique: async () => ({ fullName: 'Ana García' }),
      },
    };

    service = new CheckinServiceImpl(fakePrisma, 'test-secret-key-for-qr-verification');
  });

  it('rechaza inicializar el servicio sin secreto HMAC válido', () => {
    expect(() => new CheckinServiceImpl(fakePrisma, '')).toThrow('secreto HMAC');
    expect(() => new CheckinServiceImpl(fakePrisma, 'corto')).toThrow('secreto HMAC');
  });

  describe('generateCredential (RF-QRA-01)', () => {
    it('emite credencial con firma HMAC-SHA256 y vigencia', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      expect(cred.registrationId).toBe(REG_ID);
      expect(cred.eventId).toBe(EVENT_ID);
      expect(cred.qrPayload).toContain('ECI-QR:');
      expect(cred.token.split(':')).toHaveLength(5);
    });

    it('bloquea generación a usuario que no es el titular de la inscripción', async () => {
      await expect(service.generateCredential(REG_ID, 'otro-usuario')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('lanza ResourceNotFoundException si la inscripción no existe', async () => {
      await expect(service.generateCredential('inexistente', USER_ID)).rejects.toThrow(
        ResourceNotFoundException,
      );
    });
  });

  describe('scanAndCheckin (RF-QRA-02)', () => {
    it('valida token genuino y registra asistencia (ASISTIO) en tiempo récord < 50ms', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      const start = performance.now();
      const res = await service.scanAndCheckin(cred.token, ORGANIZER_ID, 'DOCENTE');
      const duration = performance.now() - start;

      expect(duration).toBeLessThan(50); // RNF-REN-02: Latencia de escaneo < 50ms
      expect(res.status).toBe('ASISTIO');
      expect(res.attendeeName).toBe('Ana García');
      expect(res.eventTitle).toBe('Conferencia IA');
    });

    it('rechaza token con firma adulterada con BadRequestException', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);
      const tampered = cred.token.slice(0, -5) + 'abcde';

      await expect(
        service.scanAndCheckin(tampered, ORGANIZER_ID, 'DOCENTE'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rechaza check-in si el escaneador no es el organizador ni personal autorizado', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      await expect(
        service.scanAndCheckin(cred.token, 'estudiante-cualquiera', 'ESTUDIANTE'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rechaza reutilización si la credencial ya fue escaneada previamente (status ASISTIO)', async () => {
      const cred = await service.generateCredential(REG_ID, USER_ID);

      // Simular que ya asistió
      fakePrisma.eventRegistration.findUnique = async () => ({
        id: REG_ID,
        eventId: EVENT_ID,
        userId: USER_ID,
        status: 'ASISTIO',
        event: {
          id: EVENT_ID,
          title: 'Conferencia IA',
          organizerId: ORGANIZER_ID,
          endTime: new Date(Date.now() + 3600000),
        },
      });

      await expect(
        service.scanAndCheckin(cred.token, ORGANIZER_ID, 'DOCENTE'),
      ).rejects.toThrow(BadRequestException);
    });
  });
});

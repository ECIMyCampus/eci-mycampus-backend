import { describe, expect, it, beforeEach } from 'vitest';
import { RegistrationsServiceImpl } from '../../../src/modules/registrations/services/impl/registrations.service.impl';
import { InMemoryRegistrationRepository } from '../support/fixtures';
import { InMemoryNotificationRepository } from '../../notifications/support/fixtures';
import { NotificationsServiceImpl } from '../../../src/modules/notifications/services/impl/notifications.service.impl';
import {
  BadRequestException,
  BusinessRuleException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';

describe('RegistrationsService (Unit)', () => {
  let repository: InMemoryRegistrationRepository;
  let notificationsService: NotificationsServiceImpl;
  let service: RegistrationsServiceImpl;

  const FUTURE_START = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24h futuro
  const FUTURE_END = new Date(FUTURE_START.getTime() + 2 * 60 * 60 * 1000);

  beforeEach(() => {
    repository = new InMemoryRegistrationRepository();
    const notifRepo = new InMemoryNotificationRepository();
    notificationsService = new NotificationsServiceImpl(notifRepo);
    service = new RegistrationsServiceImpl(repository, notificationsService);

    repository.events = [
      {
        id: 'evt-1',
        title: 'Seminario Cloud',
        status: 'PUBLICADO',
        startTime: FUTURE_START,
        endTime: FUTURE_END,
        maxCapacity: 10,
        availableCapacity: 10,
        organizerId: 'org-1',
      },
    ];
  });

  describe('reserveSeat (RF-INS-01, RN-005, RN-023, RNF-CAP-01)', () => {
    it('reserva cupo exitosamente, reduce aforo disponible y encola notificación (RNF-DIS-01)', async () => {
      const reg = await service.reserveSeat('evt-1', 'u-student', 'student@escuelaing.edu.co');

      expect(reg.status).toBe('CONFIRMADA');
      expect(reg.eventId).toBe('evt-1');
      expect(reg.userId).toBe('u-student');

      const event = await repository.findEventForRegistration('evt-1');
      expect(event?.availableCapacity).toBe(9); // Decremento atómico
    });

    it('RN-005: rechaza inscripción si el evento no está en estado PUBLICADO', async () => {
      repository.events[0].status = 'BORRADOR';

      await expect(service.reserveSeat('evt-1', 'u-student')).rejects.toThrow(BusinessRuleException);
    });

    it('RN-005: rechaza inscripción si el evento ya inició o finalizó', async () => {
      repository.events[0].startTime = new Date(Date.now() - 3600000); // Pasado

      await expect(service.reserveSeat('evt-1', 'u-student')).rejects.toThrow(BusinessRuleException);
    });

    it('RN-023, RNF-CAP-01: rechaza con BusinessRuleException si los cupos están agotados', async () => {
      repository.events[0].availableCapacity = 0;

      await expect(service.reserveSeat('evt-1', 'u-student')).rejects.toThrow(BusinessRuleException);
    });
  });

  describe('cancelRegistration (RF-INS-04, RN-006, RN-023)', () => {
    beforeEach(async () => {
      await service.reserveSeat('evt-1', 'u-student', 'student@escuelaing.edu.co');
    });

    it('cancela exitosamente, libera cupo disponible (RN-023) y notifica al usuario', async () => {
      await service.cancelRegistration('evt-1', 'u-student', 'student@escuelaing.edu.co');

      const reg = await repository.findUserRegistration('evt-1', 'u-student');
      expect(reg?.status).toBe('CANCELADA');
      expect(reg?.cancelledAt).toBeDefined();

      const event = await repository.findEventForRegistration('evt-1');
      expect(event?.availableCapacity).toBe(10); // Liberación atómica
    });

    it('RN-006: rechaza cancelación con BadRequestException si faltan menos de 2 horas para el inicio', async () => {
      // Modificar hora inicio a 1 hora en el futuro (< 2 horas)
      repository.events[0].startTime = new Date(Date.now() + 60 * 60 * 1000);

      await expect(
        service.cancelRegistration('evt-1', 'u-student', 'student@escuelaing.edu.co'),
      ).rejects.toThrow(BadRequestException);
    });

    it('lanza ResourceNotFoundException si el usuario no tiene inscripción confirmada', async () => {
      await expect(
        service.cancelRegistration('evt-1', 'u-otro', 'otro@escuelaing.edu.co'),
      ).rejects.toThrow(ResourceNotFoundException);
    });
  });

  describe('getAttendees y exportAttendeesCsv (RF-INS-05)', () => {
    beforeEach(() => {
      repository.attendeesMap.set('evt-1', [
        {
          registrationId: 'reg-1',
          userId: 'u-1',
          fullName: 'Juan Pérez "El Ingeniero"',
          email: 'juan.perez@escuelaing.edu.co',
          status: 'CONFIRMADA',
          registeredAt: new Date().toISOString(),
        },
      ]);
    });

    it('permite consulta de asistentes al organizador del evento', async () => {
      const res = await service.getAttendees('evt-1', 'org-1', 'ESTUDIANTE');
      expect(res.totalAttendees).toBe(1);
      expect(res.attendees[0].fullName).toContain('Juan Pérez');
    });

    it('permite consulta de asistentes a un usuario con rol ADMIN aunque no sea organizador', async () => {
      const res = await service.getAttendees('evt-1', 'admin-user', 'ADMIN');
      expect(res.totalAttendees).toBe(1);
    });

    it('bloquea con ForbiddenException a un usuario ajeno al evento', async () => {
      await expect(service.getAttendees('evt-1', 'u-random', 'ESTUDIANTE')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('exportAttendeesCsv genera archivo CSV con formato seguro y escape de comillas', async () => {
      const { filename, csv } = await service.exportAttendeesCsv('evt-1', 'org-1', 'ESTUDIANTE');
      expect(filename).toContain('asistentes_');
      expect(filename.endsWith('.csv')).toBe(true);
      expect(csv).toContain('ID Asistente,Nombre Completo,Correo Institucional');
      expect(csv).toContain('"Juan Pérez ""El Ingeniero"""');
    });
  });

  describe('Itinerario y Favoritos (RF-USR-02A, RF-USR-02B, RF-USR-03)', () => {
    it('agrega y lista actividades favoritas del estudiante', async () => {
      await service.addFavorite('evt-1', 'u-student');

      const favs = await service.getUserFavorites('u-student');
      expect(favs).toHaveLength(1);
      expect(favs[0].eventId).toBe('evt-1');

      await service.removeFavorite('evt-1', 'u-student');
      const emptyFavs = await service.getUserFavorites('u-student');
      expect(emptyFavs).toHaveLength(0);
    });

    it('retorna el itinerario del estudiante', async () => {
      await service.reserveSeat('evt-1', 'u-student');

      const itinerary = await service.getUserItinerary('u-student');
      expect(itinerary).toHaveLength(1);
      expect(itinerary[0].eventTitle).toBe('Seminario Cloud');
    });
  });
});

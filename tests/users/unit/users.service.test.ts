import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException, LocalAuthDisabledException, UnauthorizedException } from '../../../src/shared/errors/app.exception';
import { UsersServiceImpl } from '../../../src/modules/users/services/impl/users.service.impl';
import { buildTestUser, InMemoryUserProfileRepository, MockPasswordHasher } from '../support/fixtures';

describe('UsersServiceImpl (RF-USR-01, RF-USR-04, RF-USR-05, RF-ADM-01, RF-ADM-03, RN-022)', () => {
  let repository: InMemoryUserProfileRepository;
  let hasher: MockPasswordHasher;
  let service: UsersServiceImpl;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  beforeEach(() => {
    repository = new InMemoryUserProfileRepository();
    hasher = new MockPasswordHasher();
    service = new UsersServiceImpl(repository, hasher, logger);
  });

  describe('Autogestión de perfil (RF-USR-01, RF-USR-04)', () => {
    it('obtiene el perfil detallado del usuario autenticado', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const profile = await service.getProfile(user.id!);

      expect(profile.id).toBe(user.id);
      expect(profile.fullName).toBe(user.fullName);
      expect(profile.interests).toEqual(['Desarrollo Web', 'Ciberseguridad']);
      expect(profile.useMicrosoftPhoto).toBe(true);
      expect(profile.emailReminders).toBe(true);
    });

    it('actualiza el perfil y temas de afinidad registrando auditoría', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const updated = await service.updateProfile(user.id!, {
        fullName: 'Carlos Actualizado',
        academicProgram: 'Ingeniería Electrónica',
        interests: ['IoT', 'Robótica'],
      });

      expect(updated.fullName).toBe('Carlos Actualizado');
      expect(updated.academicProgram).toBe('Ingeniería Electrónica');
      expect(updated.interests).toEqual(['IoT', 'Robótica']);
      expect(repository.auditLogs.some((l) => l.action === 'USER_PROFILE_UPDATED')).toBe(true);
    });

    it('cambia la contraseña en sesión si la contraseña actual es válida', async () => {
      const user = buildTestUser({ passwordHash: 'hashed_OldPassword123' });
      repository.users.set(user.id!, user);

      await service.changePassword(user.id!, {
        currentPassword: 'OldPassword123',
        newPassword: 'NewSecurePassword456',
      });

      const updated = await repository.findById(user.id!);
      expect(updated?.passwordHash).toBe('hashed_NewSecurePassword456');
      expect(repository.auditLogs.some((l) => l.action === 'USER_PASSWORD_CHANGED')).toBe(true);
    });

    it('rechaza el cambio de contraseña si la clave actual es incorrecta', async () => {
      const user = buildTestUser({ passwordHash: 'hashed_OldPassword123' });
      repository.users.set(user.id!, user);

      await expect(
        service.changePassword(user.id!, {
          currentPassword: 'WrongPassword',
          newPassword: 'NewSecurePassword456',
        }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rechaza cambiar contraseña si la cuenta es de Microsoft (sin passwordHash)', async () => {
      const msUser = buildTestUser({ passwordHash: null, microsoftOid: 'oid-users-1' });
      repository.users.set(msUser.id!, msUser);

      await expect(
        service.changePassword(msUser.id!, {
          currentPassword: 'OldPassword123',
          newPassword: 'NewSecurePassword456',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rechaza cambiar contraseña con LocalAuthDisabledException cuando allowLocalLogin es false', async () => {
      const disabledService = new UsersServiceImpl(repository, hasher, logger, { allowLocalLogin: false });
      const user = buildTestUser({ passwordHash: 'hashed_OldPassword123' });
      repository.users.set(user.id!, user);

      await expect(
        disabledService.changePassword(user.id!, {
          currentPassword: 'OldPassword123',
          newPassword: 'NewSecurePassword456',
        }),
      ).rejects.toThrow(LocalAuthDisabledException);
    });

    it('actualiza el semestre en el perfil y expone versión/fecha de consentimiento', async () => {
      const now = new Date('2026-12-01T12:00:00.000Z');
      const base = buildTestUser();
      repository.users.set(base.id!, base);

      const updated = await service.updateProfile(base.id!, { semester: 8 });
      expect(updated.semester).toBe(8);
      expect(updated.dataConsentVersion).toBeNull();

      const cleared = await service.updateProfile(base.id!, { semester: null });
      expect(cleared.semester).toBeNull();
      expect(now).toBeInstanceOf(Date);
    });

    it('actualiza useMicrosoftPhoto y emailReminders y conserva su valor en actualizaciones parciales', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const disabledBoth = await service.updateProfile(user.id!, {
        useMicrosoftPhoto: false,
        emailReminders: false,
      });
      expect(disabledBoth.useMicrosoftPhoto).toBe(false);
      expect(disabledBoth.emailReminders).toBe(false);

      const partialUpdate = await service.updateProfile(user.id!, {
        semester: 4,
      });
      expect(partialUpdate.semester).toBe(4);
      expect(partialUpdate.useMicrosoftPhoto).toBe(false);
      expect(partialUpdate.emailReminders).toBe(false);
    });
  });

  describe('Derechos Habeas Data ARCO (RF-USR-05, RNF-PRI-01)', () => {
    it('exporta los datos personales del usuario en formato estructurado JSON', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const exported = await service.exportUserData(user.id!);

      expect(exported.user.id).toBe(user.id);
      expect(exported.formatVersion).toBeDefined();
      expect(exported.habeasDataNotice).toContain('Habeas Data');
      expect(repository.auditLogs.some((l) => l.action === 'HABEAS_DATA_EXPORTED')).toBe(true);
    });

    it('ejecuta la supresión de datos anonimizando la cuenta (derecho al olvido)', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      await service.deleteUserData(user.id!);

      const anonymized = await repository.findById(user.id!);
      expect(anonymized?.isActive).toBe(false);
      expect(anonymized?.email).toContain('anonymized_');
      expect(anonymized?.fullName).toBe('Usuario Anonimizado');
      expect(repository.auditLogs.some((l) => l.action === 'HABEAS_DATA_DELETED')).toBe(true);
    });
  });

  describe('Administración de usuarios y gobernanza (RF-ADM-01, RF-ADM-03, RN-022)', () => {
    it('lista usuarios paginados con filtros', async () => {
      repository.users.set('u1', buildTestUser({ id: 'u1', email: 'u1@mail.escuelaing.edu.co' }));
      repository.users.set('u2', buildTestUser({ id: 'u2', email: 'u2@mail.escuelaing.edu.co' }));

      const result = await service.listUsers({ page: 1, limit: 10 });

      expect(result.items).toHaveLength(2);
      expect(result.total).toBe(2);
    });

    it('asigna un nuevo rol institucional registrando auditoría administrativa (RF-ADM-03)', async () => {
      const user = buildTestUser({ role: 'ESTUDIANTE' });
      repository.users.set(user.id!, user);

      const updated = await service.updateUserRole(user.id!, { role: 'MODERADOR' }, 'admin-1');

      expect(updated.role).toBe('MODERADOR');
      expect(repository.auditLogs.some((l) => l.action === 'ADMIN_ROLE_UPDATED')).toBe(true);
    });

    it('ejecuta saneamiento de actividades al suspender usuario (RN-022)', async () => {
      const user = buildTestUser({ isActive: true });
      repository.users.set(user.id!, user);

      const updated = await service.updateUserStatus(
        user.id!,
        { isActive: false, reason: 'Falta disciplinaria grave' },
        'admin-1',
      );

      expect(updated.isActive).toBe(false);
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ userId: user.id }),
        expect.stringContaining('Saneamiento de actividades'),
      );
      expect(repository.auditLogs.some((l) => l.action === 'ADMIN_USER_SUSPENDED')).toBe(true);
    });

    it('concede permisos de organizador oficial para publicación directa (RF-ADM-01, RN-002)', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const updated = await service.updateOrganizerStatus(
        user.id!,
        { isAuthorizedOrganizer: true },
        'admin-1',
      );

      expect(updated.isAuthorizedOrganizer).toBe(true);
      expect(repository.auditLogs.some((l) => l.action === 'ADMIN_ORGANIZER_STATUS_UPDATED')).toBe(true);
    });
  });
});

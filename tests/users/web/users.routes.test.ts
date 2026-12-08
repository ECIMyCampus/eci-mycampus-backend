import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import { usersHttpModule } from '../../../src/modules/users/module';
import { UsersServiceImpl } from '../../../src/modules/users/services/impl/users.service.impl';
import type { AppConfig } from '../../../src/config/env';
import { buildTestUser, InMemoryUserProfileRepository, MockPasswordHasher } from '../support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Users API (Endpoints de Autogestión y Consola Administrativa)', () => {
  let app: FastifyInstance;
  let repository: InMemoryUserProfileRepository;
  let service: UsersServiceImpl;

  const tokenFor = (role: string, id = 'user-test-1') =>
    `Bearer ${app.jwt.sign({ id, email: `${id}@mail.escuelaing.edu.co`, fullName: 'Usuario Test', role })}`;

  beforeEach(async () => {
    repository = new InMemoryUserProfileRepository();
    const hasher = new MockPasswordHasher();
    service = new UsersServiceImpl(repository, hasher, { info() {}, warn() {}, error() {} });

    app = await buildApp(config, () => ({
      modules: [usersHttpModule({ usersService: service })],
      dispose: async () => {},
    }));
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  describe('Autogestión de usuario (RF-USR-01, RF-USR-04, RF-USR-05)', () => {
    it('GET /api/v1/users/me responde 200 con el perfil autenticado', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/users/me',
        headers: { authorization: tokenFor('ESTUDIANTE', user.id!) },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().fullName).toBe(user.fullName);
      expect(res.json().useMicrosoftPhoto).toBe(true);
      expect(res.json().emailReminders).toBe(true);
    });

    it('PATCH /api/v1/users/me/profile actualiza campos del perfil', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/users/me/profile',
        headers: { authorization: tokenFor('ESTUDIANTE', user.id!) },
        payload: {
          fullName: 'Nombre Nuevo',
          academicProgram: 'Ingeniería Biomédica',
          semester: 5,
          interests: ['Salud Digital'],
          useMicrosoftPhoto: false,
          emailReminders: false,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().fullName).toBe('Nombre Nuevo');
      expect(res.json().academicProgram).toBe('Ingeniería Biomédica');
      expect(res.json().semester).toBe(5);
      expect(res.json().useMicrosoftPhoto).toBe(false);
      expect(res.json().emailReminders).toBe(false);
    });

    it('PATCH /api/v1/users/me/profile rechaza tipos inválidos o propiedades desconocidas (.strict)', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const invalidType = await app.inject({
        method: 'PATCH',
        url: '/api/v1/users/me/profile',
        headers: { authorization: tokenFor('ESTUDIANTE', user.id!) },
        payload: { useMicrosoftPhoto: 'si' },
      });
      expect(invalidType.statusCode).toBe(400);

      const extraField = await app.inject({
        method: 'PATCH',
        url: '/api/v1/users/me/profile',
        headers: { authorization: tokenFor('ESTUDIANTE', user.id!) },
        payload: { emailReminders: false, campoInesperado: true },
      });
      expect(extraField.statusCode).toBe(400);
    });

    it('PATCH /api/v1/users/me/profile rechaza semestre fuera de rango (1..14)', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const resZero = await app.inject({
        method: 'PATCH',
        url: '/api/v1/users/me/profile',
        headers: { authorization: tokenFor('ESTUDIANTE', user.id!) },
        payload: { semester: 0 },
      });
      expect(resZero.statusCode).toBe(400);

      const resHigh = await app.inject({
        method: 'PATCH',
        url: '/api/v1/users/me/profile',
        headers: { authorization: tokenFor('ESTUDIANTE', user.id!) },
        payload: { semester: 15 },
      });
      expect(resHigh.statusCode).toBe(400);
    });

    it('PATCH /api/v1/users/me/password responde 400 para cuentas sin contraseña local', async () => {
      const msUser = buildTestUser({ passwordHash: null, microsoftOid: 'oid-route-users' });
      repository.users.set(msUser.id!, msUser);

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/users/me/password',
        headers: { authorization: tokenFor('ESTUDIANTE', msUser.id!) },
        payload: { currentPassword: 'OldPassword123', newPassword: 'NewSecurePassword456' },
      });

      expect(res.statusCode).toBe(400);
    });

    it('PATCH /api/v1/users/me/password responde 403 LOCAL_AUTH_DISABLED cuando el acceso local está apagado', async () => {
      const localUser = buildTestUser({ passwordHash: 'hashed_OldPassword123' });
      repository.users.set(localUser.id!, localUser);
      const disabledService = new UsersServiceImpl(
        repository,
        new MockPasswordHasher(),
        { info() {}, warn() {}, error() {} },
        { allowLocalLogin: false },
      );
      const disabledApp = await buildApp(config, () => ({
        modules: [usersHttpModule({ usersService: disabledService })],
        dispose: async () => {},
      }));

      try {
        const token = `Bearer ${disabledApp.jwt.sign({
          id: localUser.id!,
          email: localUser.email,
          fullName: localUser.fullName,
          role: localUser.role,
        })}`;
        const res = await disabledApp.inject({
          method: 'PATCH',
          url: '/api/v1/users/me/password',
          headers: { authorization: token },
          payload: { currentPassword: 'OldPassword123', newPassword: 'NewSecurePassword456' },
        });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({
          status: 403,
          error: 'Forbidden',
          code: 'LOCAL_AUTH_DISABLED',
          mensaje: 'Acceso habilitado únicamente con cuenta institucional de Microsoft.',
        });
      } finally {
        await disabledApp.close();
      }
    });

    it('GET /api/v1/users/me/data exporta los datos personales del usuario (Habeas Data)', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/users/me/data',
        headers: { authorization: tokenFor('ESTUDIANTE', user.id!) },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().user.id).toBe(user.id);
      expect(res.json().exportTimestamp).toBeDefined();
    });
  });

  describe('Consola administrativa de usuarios (RF-ADM-01, RF-ADM-03, RN-022)', () => {
    it('GET /api/v1/users/admin responde 403 para usuarios sin rol ADMIN', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/users/admin',
        headers: { authorization: tokenFor('ESTUDIANTE') },
      });

      expect(res.statusCode).toBe(403);
    });

    it('GET /api/v1/users/admin responde 200 con listado para rol ADMIN', async () => {
      repository.users.set('u1', buildTestUser({ id: 'u1' }));

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/users/admin',
        headers: { authorization: tokenFor('ADMIN', 'admin-id') },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().items).toHaveLength(1);
    });

    it('PATCH /api/v1/users/admin/:id/role actualiza el rol de un usuario', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/users/admin/${user.id}/role`,
        headers: { authorization: tokenFor('ADMIN', 'admin-id') },
        payload: { role: 'MODERADOR' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().role).toBe('MODERADOR');
    });

    it('PATCH /api/v1/users/admin/:id/status suspende usuario ejecutando saneamiento (RN-022)', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/users/admin/${user.id}/status`,
        headers: { authorization: tokenFor('ADMIN', 'admin-id') },
        payload: { isActive: false, reason: 'Suspensión académica preventiva' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().isActive).toBe(false);
    });

    it('PATCH /api/v1/users/admin/:id/organizer habilita permisos de organizador oficial', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/users/admin/${user.id}/organizer`,
        headers: { authorization: tokenFor('ADMIN', 'admin-id') },
        payload: { isAuthorizedOrganizer: true },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().isAuthorizedOrganizer).toBe(true);
    });
  });
});

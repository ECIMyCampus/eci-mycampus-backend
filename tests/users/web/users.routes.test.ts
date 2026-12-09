import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import { adminPermissionsHttpModule, usersHttpModule } from '../../../src/modules/users/module';
import { UsersServiceImpl } from '../../../src/modules/users/services/impl/users.service.impl';
import type { AppConfig } from '../../../src/config/env';
import type { UserCapability, UserRole } from '../../../src/shared/security/identity';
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

  const tokenFor = (role: UserRole, id = 'user-test-1', permissions?: UserCapability[]) =>
    `Bearer ${app.jwt.sign({
      id,
      email: `${id}@mail.escuelaing.edu.co`,
      fullName: 'Usuario Test',
      role,
      ...(permissions !== undefined ? { permissions } : {}),
    })}`;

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
      expect(res.json().affiliation).toBe('ESTUDIANTE');
      expect(res.json().permissions).toEqual([]);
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

    it('restringe las 5 rutas de /api/v1/users/admin* exclusivamente a ADMINISTRADOR (401/403 matriz PR-1.5C)', async () => {
      const target = buildTestUser({ id: 'user-matrix-target', email: 'matrix.target@mail.escuelaing.edu.co' });
      const adminKeeper = buildTestUser({
        id: 'admin-keeper',
        email: 'admin.keeper@escuelaing.edu.co',
        affiliation: 'PERSONAL',
        capabilities: ['ADMINISTRADOR'],
      });
      repository.users.set(target.id!, target);
      repository.users.set(adminKeeper.id!, adminKeeper);

      const adminOps: Array<{ method: 'GET' | 'PATCH'; url: string; payload?: object }> = [
        { method: 'GET', url: '/api/v1/users/admin' },
        { method: 'GET', url: `/api/v1/users/admin/${target.id}` },
        { method: 'PATCH', url: `/api/v1/users/admin/${target.id}/role`, payload: { role: 'DOCENTE' } },
        {
          method: 'PATCH',
          url: `/api/v1/users/admin/${target.id}/status`,
          payload: { isActive: false, reason: 'Suspensión de prueba' },
        },
        { method: 'PATCH', url: `/api/v1/users/admin/${target.id}/organizer`, payload: { isAuthorizedOrganizer: true } },
      ];

      for (const op of adminOps) {
        expect((await app.inject({ method: op.method, url: op.url, payload: op.payload })).statusCode).toBe(401);
        expect(
          (
            await app.inject({
              method: op.method,
              url: op.url,
              headers: { authorization: 'Bearer invalid.jwt' },
              payload: op.payload,
            })
          ).statusCode,
        ).toBe(401);
      }

      const denied: Array<[string, UserRole, UserCapability[]]> = [
        ['ESTUDIANTE', 'ESTUDIANTE', []],
        ['DOCENTE sin capacidades', 'DOCENTE', []],
        ['PUBLICADOR', 'DOCENTE', ['PUBLICADOR']],
        ['APROBADOR', 'MODERADOR', ['APROBADOR']],
        ['DOCENTE + APROBADOR', 'DOCENTE', ['APROBADOR']],
        ['PUBLICADOR + APROBADOR', 'MODERADOR', ['PUBLICADOR', 'APROBADOR']],
        ['ADMIN heredado sin capacidad ADMINISTRADOR', 'ADMIN', []],
      ];

      for (const [label, role, caps] of denied) {
        const headers = { authorization: tokenFor(role, 'non-admin-actor', caps) };
        for (const op of adminOps) {
          const res = await app.inject({ method: op.method, url: op.url, headers, payload: op.payload });
          expect(res.statusCode, `${label} -> ${op.method} ${op.url}`).toBe(403);
        }
      }

      const allowed: Array<[string, UserRole, UserCapability[]]> = [
        ['ADMINISTRADOR', 'ADMIN', ['ADMINISTRADOR']],
        ['APROBADOR + ADMINISTRADOR', 'ADMIN', ['APROBADOR', 'ADMINISTRADOR']],
        ['DOCENTE + ADMINISTRADOR', 'DOCENTE', ['ADMINISTRADOR']],
        ['PUBLICADOR + ADMINISTRADOR', 'ADMIN', ['PUBLICADOR', 'ADMINISTRADOR']],
      ];

      for (const [label, role, caps] of allowed) {
        const headers = { authorization: tokenFor(role, 'admin-actor-ok', caps) };
        for (const op of adminOps) {
          const res = await app.inject({ method: op.method, url: op.url, headers, payload: op.payload });
          expect(res.statusCode, `${label} -> ${op.method} ${op.url}`).toBe(200);
        }
      }
    });
  });

  describe('Gestión de capacidades (/api/v1/admin/users/:id/permissions) y CI-08 (PR-1.4)', () => {
    let authzApp: FastifyInstance;

    const adminId = '11111111-1111-4111-8111-111111111111';
    const secondAdminId = '22222222-2222-4222-8222-222222222222';
    const targetId = '33333333-3333-4333-8333-333333333333';
    const approverId = '44444444-4444-4444-8444-444444444444';
    const missingId = '99999999-9999-4999-8999-999999999999';

    const jwtFor = (userId: string) => {
      const user = repository.users.get(userId)!;
      return `Bearer ${authzApp.jwt.sign({
        id: user.id!,
        email: user.email,
        affiliation: user.affiliation,
        permissions: [...user.capabilities],
        tokenVersion: user.tokenVersion,
        role: user.role,
      })}`;
    };

    beforeEach(async () => {
      authzApp = await buildApp(config, () => ({
        modules: [
          usersHttpModule({ usersService: service }),
          adminPermissionsHttpModule({ usersService: service }),
        ],
        verifyActorSession: (userId) => repository.findSessionStateById(userId),
        dispose: async () => {},
      }));

      repository.users.set(
        adminId,
        buildTestUser({
          id: adminId,
          email: 'admin1@escuelaing.edu.co',
          affiliation: 'PERSONAL',
          capabilities: ['ADMINISTRADOR', 'APROBADOR', 'PUBLICADOR'],
        }),
      );
      repository.users.set(
        secondAdminId,
        buildTestUser({
          id: secondAdminId,
          email: 'admin2@escuelaing.edu.co',
          affiliation: 'PERSONAL',
          capabilities: ['ADMINISTRADOR', 'APROBADOR', 'PUBLICADOR'],
        }),
      );
      repository.users.set(
        approverId,
        buildTestUser({
          id: approverId,
          email: 'aprobador@escuelaing.edu.co',
          affiliation: 'PERSONAL',
          capabilities: ['APROBADOR'],
        }),
      );
      repository.users.set(
        targetId,
        buildTestUser({
          id: targetId,
          email: 'docente@escuelaing.edu.co',
          affiliation: 'PERSONAL',
          capabilities: [],
        }),
      );
    });

    afterEach(async () => {
      if (authzApp) {
        await authzApp.close();
      }
    });

    it('exige capacidad ADMINISTRADOR en GET y PUT /api/v1/admin/users/:id/permissions (401/403)', async () => {
      expect(
        (await authzApp.inject({ method: 'GET', url: `/api/v1/admin/users/${targetId}/permissions` })).statusCode,
      ).toBe(401);
      expect(
        (
          await authzApp.inject({
            method: 'GET',
            url: `/api/v1/admin/users/${targetId}/permissions`,
            headers: { authorization: jwtFor(approverId) },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await authzApp.inject({
            method: 'PUT',
            url: `/api/v1/admin/users/${targetId}/permissions`,
            headers: { authorization: jwtFor(targetId) },
            payload: { permissions: ['PUBLICADOR'] },
          })
        ).statusCode,
      ).toBe(403);
    });

    it('valida UUID, conjunto cerrado de capacidades, duplicados, campos extra (400) y usuario inexistente (404)', async () => {
      const adminHeader = { authorization: jwtFor(adminId) };

      expect(
        (
          await authzApp.inject({
            method: 'GET',
            url: '/api/v1/admin/users/no-uuid/permissions',
            headers: adminHeader,
          })
        ).statusCode,
      ).toBe(400);

      expect(
        (
          await authzApp.inject({
            method: 'PUT',
            url: `/api/v1/admin/users/${targetId}/permissions`,
            headers: adminHeader,
            payload: { permissions: ['SUPERUSER'] },
          })
        ).statusCode,
      ).toBe(400);

      expect(
        (
          await authzApp.inject({
            method: 'PUT',
            url: `/api/v1/admin/users/${targetId}/permissions`,
            headers: adminHeader,
            payload: { permissions: ['PUBLICADOR', 'PUBLICADOR'] },
          })
        ).statusCode,
      ).toBe(400);

      expect(
        (
          await authzApp.inject({
            method: 'PUT',
            url: `/api/v1/admin/users/${targetId}/permissions`,
            headers: adminHeader,
            payload: { permissions: ['PUBLICADOR'], affiliation: 'PERSONAL' },
          })
        ).statusCode,
      ).toBe(400);

      expect(
        (
          await authzApp.inject({
            method: 'GET',
            url: `/api/v1/admin/users/${missingId}/permissions`,
            headers: adminHeader,
          })
        ).statusCode,
      ).toBe(404);
    });

    it('concede y revoca capacidades con sessionsRevoked, auditoría sin PII y rechazo inmediato CI-08 (401)', async () => {
      const adminHeader = { authorization: jwtFor(adminId) };
      const approverJwtBeforeRevoke = jwtFor(approverId);

      // Token vigente del aprobador antes de modificar sus permisos.
      expect(
        (
          await authzApp.inject({
            method: 'GET',
            url: '/api/v1/users/me',
            headers: { authorization: approverJwtBeforeRevoke },
          })
        ).statusCode,
      ).toBe(200);

      const grantPub = await authzApp.inject({
        method: 'PUT',
        url: `/api/v1/admin/users/${approverId}/permissions`,
        headers: adminHeader,
        payload: { permissions: ['PUBLICADOR', 'APROBADOR'] },
      });
      expect(grantPub.statusCode).toBe(200);
      expect(grantPub.json()).toMatchObject({
        userId: approverId,
        affiliation: 'PERSONAL',
        permissions: ['PUBLICADOR', 'APROBADOR'],
        role: 'MODERADOR',
        isAuthorizedOrganizer: true,
        sessionsRevoked: false,
      });

      // Al retirar APROBADOR, sessionsRevoked es true y el token previo queda rechazado inmediatamente (401).
      const revokeApprover = await authzApp.inject({
        method: 'PUT',
        url: `/api/v1/admin/users/${approverId}/permissions`,
        headers: adminHeader,
        payload: { permissions: ['PUBLICADOR'] },
      });
      expect(revokeApprover.statusCode).toBe(200);
      expect(revokeApprover.json()).toMatchObject({
        permissions: ['PUBLICADOR'],
        role: 'DOCENTE',
        isAuthorizedOrganizer: true,
        sessionsRevoked: true,
      });

      const afterRevokeRes = await authzApp.inject({
        method: 'GET',
        url: '/api/v1/users/me',
        headers: { authorization: approverJwtBeforeRevoke },
      });
      expect(afterRevokeRes.statusCode).toBe(401);

      const audit = repository.auditLogs.find((entry) => entry.action === 'USER_PERMISSIONS_UPDATED');
      expect(audit).toBeDefined();
      expect(JSON.stringify(audit?.payload)).not.toContain('@escuelaing.edu.co');
      expect(JSON.stringify(audit?.payload)).not.toContain('Usuario Prueba');
    });

    it('rechaza con 409 auto-revocación, último administrador activo, concurrencia mutua y usuario inactivo', async () => {
      // Auto-revocación bloqueada (409).
      const selfRevoke = await authzApp.inject({
        method: 'PUT',
        url: `/api/v1/admin/users/${adminId}/permissions`,
        headers: { authorization: jwtFor(adminId) },
        payload: { permissions: ['PUBLICADOR'] },
      });
      expect(selfRevoke.statusCode).toBe(409);

      // Dos admins intentando revocarse mutuamente de forma concurrente: uno triunfa (200) y el otro queda bloqueado (409).
      const [first, second] = await Promise.all([
        authzApp.inject({
          method: 'PUT',
          url: `/api/v1/admin/users/${secondAdminId}/permissions`,
          headers: { authorization: jwtFor(adminId) },
          payload: { permissions: [] },
        }),
        authzApp.inject({
          method: 'PUT',
          url: `/api/v1/admin/users/${adminId}/permissions`,
          headers: { authorization: jwtFor(secondAdminId) },
          payload: { permissions: [] },
        }),
      ]);
      expect([first.statusCode, second.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);

      const activeAdmins = [...repository.users.values()].filter(
        (u) => u.isActive && u.hasCapability('ADMINISTRADOR'),
      );
      expect(activeAdmins).toHaveLength(1);

      const survivingAdminId = activeAdmins[0].id!;
      const survivingAdminHeader = { authorization: jwtFor(survivingAdminId) };

      const inactiveUser = buildTestUser({
        id: '55555555-5555-4555-8555-555555555555',
        email: 'inactiva@mail.escuelaing.edu.co',
        isActive: false,
      });
      repository.users.set(inactiveUser.id!, inactiveUser);
      const inactiveUpdate = await authzApp.inject({
        method: 'PUT',
        url: `/api/v1/admin/users/${inactiveUser.id}/permissions`,
        headers: survivingAdminHeader,
        payload: { permissions: ['PUBLICADOR'] },
      });
      expect(inactiveUpdate.statusCode).toBe(409);
    });

    it('PATCH /api/v1/users/admin/:id/organizer sincroniza únicamente PUBLICADOR preservando APROBADOR', async () => {
      const adminHeader = { authorization: jwtFor(adminId) };

      const res = await authzApp.inject({
        method: 'PATCH',
        url: `/api/v1/users/admin/${approverId}/organizer`,
        headers: adminHeader,
        payload: { isAuthorizedOrganizer: true },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        permissions: ['PUBLICADOR', 'APROBADOR'],
        isAuthorizedOrganizer: true,
        role: 'MODERADOR',
      });

      const resOff = await authzApp.inject({
        method: 'PATCH',
        url: `/api/v1/users/admin/${approverId}/organizer`,
        headers: adminHeader,
        payload: { isAuthorizedOrganizer: false },
      });
      expect(resOff.statusCode).toBe(200);
      expect(resOff.json()).toMatchObject({
        permissions: ['APROBADOR'],
        isAuthorizedOrganizer: true,
        role: 'MODERADOR',
      });
    });
  });
});

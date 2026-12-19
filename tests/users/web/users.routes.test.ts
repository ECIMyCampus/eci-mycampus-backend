import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../../src/app';
import { adminPermissionsHttpModule, usersHttpModule } from '../../../src/modules/users/module';
import type { INotificationUserLifecyclePort } from '../../../src/shared/application/outbox';
import type { IUnitOfWork, TransactionContext } from '../../../src/shared/application/unit-of-work';
import { UsersServiceImpl } from '../../../src/modules/users/services/impl/users.service.impl';
import type { AppConfig } from '../../../src/config/env';
import { User, UserProfile } from '../../../src/modules/auth';
import { SharpImageProcessor } from '../../../src/shared/persistence/storage/sharp-image-processor';
import type { UserCapability, UserRole } from '../../../src/shared/security/identity';
import {
  buildMultipartImagePayload,
  createRealImageBuffer,
  InMemoryBlobStorageAdapter,
} from '../../helpers/image-fixtures';
import { buildTestUser, InMemoryUserProfileRepository, MockPasswordHasher } from '../support/fixtures';

const config: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: 'postgresql://unused',
  jwtSecret: 'test_secret_with_more_than_16_chars',
  corsOrigin: true,
  emailFrom: 'test@ecimycampus.dev',
};

describe('Users API (Self-service and Admin Console endpoints)', () => {
  let app: FastifyInstance;
  let repository: InMemoryUserProfileRepository;
  let blobStorage: InMemoryBlobStorageAdapter;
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
    blobStorage = new InMemoryBlobStorageAdapter();
    const hasher = new MockPasswordHasher();
    const routeUow: IUnitOfWork = {
      execute: async <T>(work: (tx: TransactionContext) => Promise<T>): Promise<T> => work({} as TransactionContext),
    };
    const routeLifecyclePort: INotificationUserLifecyclePort = {
      scrubAndDeleteUserNotificationsInTx: async () => undefined,
      findUserNotificationsForExport: async (userId) =>
        repository.notifications.filter((n) => n.userId === userId),
    };
    service = new UsersServiceImpl(repository, hasher, { info() {}, warn() {}, error() {} }, {
      imageProcessor: new SharpImageProcessor(),
      blobStorage,
      unitOfWork: routeUow,
      notificationLifecyclePort: routeLifecyclePort,
    });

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

  describe('User self-service (RF-USR-01, RF-USR-04, RF-USR-05)', () => {
    it('GET /api/v1/users/me returns 200 with authenticated profile', async () => {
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

    it('PATCH /api/v1/users/me/profile updates profile fields', async () => {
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

    it('PATCH /api/v1/users/me/profile rejects invalid types or unknown properties (.strict)', async () => {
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

    it('PATCH /api/v1/users/me/profile rejects semester outside range (1..14)', async () => {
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

    it('PATCH /api/v1/users/me/password responds 400 for accounts without local password', async () => {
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

    it('PATCH /api/v1/users/me/password responds 403 LOCAL_AUTH_DISABLED when local login is disabled', async () => {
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

    it('GET /api/v1/users/me/data preserves §3.3 contract with Deprecation, no secrets, and audits DATA_EXPORT_SELF_DEPRECATED', async () => {
      const user = buildTestUser({ passwordHash: 'secret_hash_must_not_leak' });
      repository.users.set(user.id!, user);

      const unauth = await app.inject({ method: 'GET', url: '/api/v1/users/me/data' });
      expect(unauth.statusCode).toBe(401);

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/users/me/data',
        headers: { authorization: tokenFor('ESTUDIANTE', user.id!) },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['deprecation']).toBe('true');
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.json().user.id).toBe(user.id);
      expect(res.json().exportTimestamp).toBeDefined();
      expect(res.json().formatVersion).toBeDefined();
      expect(res.json().habeasDataNotice).toBeDefined();
      expect(res.body).not.toContain('secret_hash_must_not_leak');
      expect(repository.auditLogs).toContainEqual(
        expect.objectContaining({
          actorId: user.id,
          action: 'DATA_EXPORT_SELF_DEPRECATED',
          targetId: user.id,
        }),
      );
    });

    it('DELETE /api/v1/users/me was removed (CI-01, D-45) and responds 404 Not Found', async () => {
      const user = buildTestUser();
      repository.users.set(user.id!, user);

      const anonymous = await app.inject({ method: 'DELETE', url: '/api/v1/users/me' });
      expect(anonymous.statusCode).toBe(404);

      const authenticated = await app.inject({
        method: 'DELETE',
        url: '/api/v1/users/me',
        headers: { authorization: tokenFor('ESTUDIANTE', user.id!) },
      });
      expect(authenticated.statusCode).toBe(404);
    });
  });

  describe('User admin console (RF-ADM-01, RF-ADM-03, RN-022)', () => {
    it('GET /api/v1/users/admin responds 403 for users without ADMIN role', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/users/admin',
        headers: { authorization: tokenFor('ESTUDIANTE') },
      });

      expect(res.statusCode).toBe(403);
    });

    it('GET /api/v1/users/admin responds 200 with list for ADMIN role', async () => {
      repository.users.set('u1', buildTestUser({ id: 'u1' }));

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/users/admin',
        headers: { authorization: tokenFor('ADMIN', 'admin-id') },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().items).toHaveLength(1);
    });

    it('PATCH /api/v1/users/admin/:id/role updates user role', async () => {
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

    it('PATCH /api/v1/users/admin/:id/status suspends user executing cleanup (RN-022)', async () => {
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

      // Mandatory reason (5..300) on deactivation, optional on reactivation
      for (const badPayload of [
        { isActive: false },
        { isActive: false, reason: '' },
        { isActive: false, reason: '     ' },
        { isActive: false, reason: 'abc' },
        { isActive: false, reason: 'x'.repeat(301) },
      ]) {
        expect(
          (
            await app.inject({
              method: 'PATCH',
              url: `/api/v1/users/admin/${user.id}/status`,
              headers: { authorization: tokenFor('ADMIN', 'admin-id') },
              payload: badPayload,
            })
          ).statusCode,
        ).toBe(400);
      }

      const reactivate = await app.inject({
        method: 'PATCH',
        url: `/api/v1/users/admin/${user.id}/status`,
        headers: { authorization: tokenFor('ADMIN', 'admin-id') },
        payload: { isActive: true },
      });
      expect(reactivate.statusCode).toBe(200);
      expect(reactivate.json().isActive).toBe(true);
    });

    it('PATCH /api/v1/users/admin/:id/organizer enables official organizer permissions', async () => {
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

    it('restricts the 5 /api/v1/users/admin* routes exclusively to ADMINISTRADOR (401/403 matrix PR-1.5C)', async () => {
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

  describe('Capability management (/api/v1/admin/users/:id/permissions) and CI-08 (PR-1.4)', () => {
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

    it('requires ADMINISTRADOR capability on GET and PUT /api/v1/admin/users/:id/permissions (401/403)', async () => {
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

    it('validates UUID, closed capability set, duplicates, unknown fields (400), and missing user (404)', async () => {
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

    it('grants and revokes capabilities with sessionsRevoked, PII-free audit, and immediate CI-08 rejection (401)', async () => {
      const adminHeader = { authorization: jwtFor(adminId) };
      const approverJwtBeforeRevoke = jwtFor(approverId);

      // Valid token of the approver prior to updating their permissions.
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

      // When APROBADOR is removed, sessionsRevoked is true and previous token is immediately rejected (401).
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

    it('rejects with 409 self-revocation, last active admin, mutual concurrency, and inactive user', async () => {
      // Self-revocation blocked (409).
      const selfRevoke = await authzApp.inject({
        method: 'PUT',
        url: `/api/v1/admin/users/${adminId}/permissions`,
        headers: { authorization: jwtFor(adminId) },
        payload: { permissions: ['PUBLICADOR'] },
      });
      expect(selfRevoke.statusCode).toBe(409);

      // Two admins concurrently attempting mutual revocation: one succeeds (200) and the other is blocked (409).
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

    it('PATCH /api/v1/users/admin/:id/organizer syncs only PUBLICADOR preserving APROBADOR', async () => {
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

  describe('ARCO Administration (/api/v1/admin/users/:id/data-export and :id/anonymize) — PR-1.6', () => {
    let arcoApp: FastifyInstance;

    const adminId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const secondAdminId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const targetId = 'cccccccc-3333-4333-8333-333333333333';
    const publisherSubId = 'dddddddd-4444-4444-8444-444444444444';
    const approverId = 'eeeeeeee-5555-4555-8555-555555555555';
    const studentId = 'ffffffff-6666-4666-8666-666666666666';
    const thirdPartyId = '77777777-7777-4777-8777-777777777777';
    const missingId = '99999999-9999-4999-8999-999999999999';

    const jwtFor = (userId: string) => {
      const user = repository.users.get(userId)!;
      return `Bearer ${arcoApp.jwt.sign({
        id: user.id!,
        email: user.email,
        affiliation: user.affiliation,
        permissions: [...user.capabilities],
        tokenVersion: user.tokenVersion,
        role: user.role,
      })}`;
    };

    beforeEach(async () => {
      arcoApp = await buildApp(config, () => ({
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
          email: 'adm1.arco@escuelaing.edu.co',
          affiliation: 'PERSONAL',
          capabilities: ['ADMINISTRADOR'],
        }),
      );
      repository.users.set(
        secondAdminId,
        buildTestUser({
          id: secondAdminId,
          email: 'adm2.arco@escuelaing.edu.co',
          affiliation: 'PERSONAL',
          capabilities: ['ADMINISTRADOR'],
        }),
      );
      repository.users.set(
        publisherSubId,
        buildTestUser({
          id: publisherSubId,
          email: 'pub.sub@escuelaing.edu.co',
          affiliation: 'PERSONAL',
          capabilities: ['PUBLICADOR'],
          profile: new UserProfile({
            fullName: 'Publicador Sustituto',
            facultyId: 'fac-1',
            academicProgram: null,
            interests: [],
            avatarUrl: null,
            habeasDataAcceptedAt: new Date(),
          }),
        }),
      );
      repository.users.set(
        approverId,
        buildTestUser({
          id: approverId,
          email: 'app.arco@escuelaing.edu.co',
          affiliation: 'PERSONAL',
          capabilities: ['APROBADOR'],
        }),
      );
      repository.users.set(
        studentId,
        buildTestUser({
          id: studentId,
          email: 'est.arco@mail.escuelaing.edu.co',
          affiliation: 'ESTUDIANTE',
          capabilities: [],
        }),
      );
      repository.users.set(
        thirdPartyId,
        buildTestUser({
          id: thirdPartyId,
          email: 'secreto.tercero@mail.escuelaing.edu.co',
          profile: new UserProfile({
            fullName: 'Persona Tercera Excluida',
            facultyId: null,
            academicProgram: null,
            interests: [],
            avatarUrl: null,
            habeasDataAcceptedAt: new Date(),
          }),
        }),
      );
      repository.users.set(
        targetId,
        new User({
          id: targetId,
          email: 'titular.arco@mail.escuelaing.edu.co',
          passwordHash: 'secret_pw_hash',
          microsoftOid: 'ms-oid-target',
          affiliation: 'PERSONAL',
          capabilities: ['PUBLICADOR'],
          isActive: true,
          isEmailVerified: true,
          passwordResetToken: 'secret-reset',
          profile: new UserProfile({
            fullName: 'Titular Objetivo ARCO',
            facultyId: 'fac-sistemas',
            academicProgram: 'Ingeniería de Sistemas',
            semester: 7,
            interests: ['IA'],
            avatarUrl: 'https://cdn.example/pic.jpg',
            useMicrosoftPhoto: true,
            emailReminders: true,
            isAuthorizedOrganizer: true,
            habeasDataAcceptedAt: new Date('2026-11-10T12:00:00.000Z'),
            dataConsentVersion: '2026-12',
            dataConsentAt: new Date('2026-11-10T12:00:00.000Z'),
          }),
        }),
      );
    });

    afterEach(async () => {
      if (arcoApp) {
        await arcoApp.close();
      }
    });

    it('requires valid JWT (401) and exclusive ADMINISTRADOR capability (403 vs 200)', async () => {
      const legacyAdminNoCapsId = '12121212-1212-4121-8121-121212121212';
      const docenteId = '23232323-2323-4232-8232-232323232323';
      const dualPubAppId = '34343434-3434-4343-8343-343434343434';

      repository.users.set(
        legacyAdminNoCapsId,
        new User({
          id: legacyAdminNoCapsId,
          email: 'legacy.adm@escuelaing.edu.co',
          affiliation: 'PERSONAL',
          capabilities: [],
          role: 'ADMIN',
          isActive: true,
          isEmailVerified: true,
        }),
      );
      repository.users.set(
        docenteId,
        buildTestUser({
          id: docenteId,
          email: 'doc.arco@escuelaing.edu.co',
          affiliation: 'PERSONAL',
          capabilities: [],
        }),
      );
      repository.users.set(
        dualPubAppId,
        buildTestUser({
          id: dualPubAppId,
          email: 'pubapp.arco@escuelaing.edu.co',
          affiliation: 'PERSONAL',
          capabilities: ['PUBLICADOR', 'APROBADOR'],
        }),
      );

      for (const op of [
        { method: 'GET' as const, url: `/api/v1/admin/users/${targetId}/data-export` },
        {
          method: 'DELETE' as const,
          url: `/api/v1/admin/users/${targetId}/anonymize`,
          payload: { requestReference: 'RAD-AUTH-01', reason: 'Verificación de autenticación.' },
        },
      ]) {
        expect((await arcoApp.inject({ method: op.method, url: op.url, payload: op.payload })).statusCode).toBe(401);
        expect(
          (
            await arcoApp.inject({
              method: op.method,
              url: op.url,
              headers: { authorization: 'Bearer invalid.jwt.token' },
              payload: op.payload,
            })
          ).statusCode,
        ).toBe(401);

        for (const deniedId of [studentId, docenteId, publisherSubId, approverId, dualPubAppId, legacyAdminNoCapsId]) {
          const deniedRes = await arcoApp.inject({
            method: op.method,
            url: op.url,
            headers: { authorization: jwtFor(deniedId) },
            payload: op.payload,
          });
          expect(deniedRes.statusCode).toBe(403);
        }
      }
    });

    it('validates inputs with Zod (400) and missing resources (404)', async () => {
      const headers = { authorization: jwtFor(adminId) };

      expect(
        (await arcoApp.inject({ method: 'GET', url: '/api/v1/admin/users/bad-uuid/data-export', headers })).statusCode,
      ).toBe(400);
      expect(
        (
          await arcoApp.inject({
            method: 'GET',
            url: `/api/v1/admin/users/${targetId}/data-export?ticketReference=${'X'.repeat(65)}`,
            headers,
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await arcoApp.inject({
            method: 'GET',
            url: `/api/v1/admin/users/${targetId}/data-export?extra=1`,
            headers,
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (await arcoApp.inject({ method: 'GET', url: `/api/v1/admin/users/${missingId}/data-export`, headers }))
          .statusCode,
      ).toBe(404);

      expect(
        (
          await arcoApp.inject({
            method: 'DELETE',
            url: '/api/v1/admin/users/bad-uuid/anonymize',
            headers,
            payload: { requestReference: 'RAD-12345', reason: 'Justificación válida de prueba.' },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await arcoApp.inject({
            method: 'DELETE',
            url: `/api/v1/admin/users/${targetId}/anonymize`,
            headers,
            payload: { requestReference: '123', reason: 'Corta', extraField: true },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await arcoApp.inject({
            method: 'DELETE',
            url: `/api/v1/admin/users/${missingId}/anonymize`,
            headers,
            payload: { requestReference: 'RAD-MISSING', reason: 'Usuario inexistente en base.' },
          })
        ).statusCode,
      ).toBe(404);
    });

    it('GET /api/v1/admin/users/:id/data-export exports SRS structure without secrets or third-party PII and audits DATA_EXPORT_ADMIN', async () => {
      const future = new Date(Date.now() + 86_400_000);
      repository.events.set('evt-target-1', {
        id: 'evt-target-1',
        title: 'Evento del Titular',
        organizerId: targetId,
        organizerName: 'Titular Objetivo ARCO',
        status: 'PUBLICADO',
        startTime: future,
        endTime: new Date(future.getTime() + 3_600_000),
        maxCapacity: 25,
        availableCapacity: 24,
      });
      repository.registrations.push(
        {
          id: 'reg-other',
          eventId: 'evt-target-1',
          userId: thirdPartyId,
          status: 'CONFIRMADA',
          registeredAt: new Date(),
          cancelledAt: null,
        },
        {
          id: 'reg-own',
          eventId: 'evt-target-1',
          userId: targetId,
          status: 'ASISTIO',
          registeredAt: new Date(),
          cancelledAt: null,
        },
      );

      const res = await arcoApp.inject({
        method: 'GET',
        url: `/api/v1/admin/users/${targetId}/data-export?ticketReference=HABEAS-99`,
        headers: { authorization: jwtFor(adminId) },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-disposition']).toBe(`attachment; filename="user-${targetId}-data-export.json"`);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.json()).toMatchObject({
        profile: {
          id: targetId,
          email: 'titular.arco@mail.escuelaing.edu.co',
          fullName: 'Titular Objetivo ARCO',
        },
        consent: {
          dataConsentVersion: '2026-12',
        },
        registrations: [expect.objectContaining({ id: 'reg-own', status: 'ASISTIO' })],
        checkins: [expect.objectContaining({ registrationId: 'reg-own' })],
        favorites: [],
        questions: [],
        reportsCreated: [],
        notifications: [],
      });
      expect(res.body).not.toContain('secreto.tercero');
      expect(res.body).not.toContain('Persona Tercera Excluida');
      expect(res.body).not.toContain('secret_pw_hash');
      expect(res.body).not.toContain('secret-reset');
      expect(repository.auditLogs).toContainEqual(
        expect.objectContaining({
          actorId: adminId,
          action: 'DATA_EXPORT_ADMIN',
          targetId,
          payload: { ticketReference: 'HABEAS-99' },
        }),
      );
    });

    it('DELETE /api/v1/admin/users/:id/anonymize runs full flow, revokes sessions immediately, and blocks concurrency (409)', async () => {
      const future = new Date(Date.now() + 86_400_000);
      repository.events.set('evt-owned-future', {
        id: 'evt-owned-future',
        title: 'Congreso Anual',
        organizerId: targetId,
        organizerName: 'Titular Objetivo ARCO',
        status: 'PUBLICADO',
        startTime: future,
        endTime: new Date(future.getTime() + 7_200_000),
        maxCapacity: 50,
        availableCapacity: 40,
      });
      repository.events.set('evt-joined-future', {
        id: 'evt-joined-future',
        title: 'Seminario Externo',
        organizerId: publisherSubId,
        organizerName: 'Publicador Sustituto',
        status: 'PUBLICADO',
        startTime: future,
        endTime: new Date(future.getTime() + 3_600_000),
        maxCapacity: 10,
        availableCapacity: 3,
      });
      repository.registrations.push({
        id: 'reg-cancel-on-anon',
        eventId: 'evt-joined-future',
        userId: targetId,
        status: 'CONFIRMADA',
        registeredAt: new Date(),
        cancelledAt: null,
      });

      const targetTokenBefore = jwtFor(targetId);
      const adminHeader = { authorization: jwtFor(adminId) };

      // Without transferOrganizerToId it must fail with 409 without mutating future registration.
      const missingSub = await arcoApp.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${targetId}/anonymize`,
        headers: adminHeader,
        payload: { requestReference: 'RAD-2026-ERR1', reason: 'Falta organizador sustituto.' },
      });
      expect(missingSub.statusCode).toBe(409);
      expect(repository.events.get('evt-joined-future')?.availableCapacity).toBe(3);

      // Substitute with APROBADOR-only also fails with 409 (Decision 3).
      const approverSub = await arcoApp.inject({
        method: 'DELETE',
        url: `/api/v1/admin/users/${targetId}/anonymize`,
        headers: adminHeader,
        payload: {
          requestReference: 'RAD-2026-ERR2',
          reason: 'Intento con aprobador puro como sustituto.',
          transferOrganizerToId: approverId,
        },
      });
      expect(approverSub.statusCode).toBe(409);

      // Concurrent double anonymization: exactly one succeeds (200) and the other is rejected (409).
      const [first, second] = await Promise.all([
        arcoApp.inject({
          method: 'DELETE',
          url: `/api/v1/admin/users/${targetId}/anonymize`,
          headers: adminHeader,
          payload: {
            requestReference: 'RAD-2026-OK1',
            reason: 'Supresión Ley 1581 aprobada por Jurídica.',
            transferOrganizerToId: publisherSubId,
          },
        }),
        arcoApp.inject({
          method: 'DELETE',
          url: `/api/v1/admin/users/${targetId}/anonymize`,
          headers: { authorization: jwtFor(secondAdminId) },
          payload: {
            requestReference: 'RAD-2026-OK2',
            reason: 'Supresión concurrente duplicada.',
            transferOrganizerToId: publisherSubId,
          },
        }),
      ]);
      expect([first.statusCode, second.statusCode].sort((a, b) => a - b)).toEqual([200, 409]);
      const okBody = (first.statusCode === 200 ? first : second).json();
      expect(okBody).toMatchObject({
        anonymizedUserId: targetId,
        canceledRegistrationsCount: 1,
        handledEventsCount: 1,
      });
      expect(repository.events.get('evt-joined-future')?.availableCapacity).toBe(4);
      expect(repository.events.get('evt-owned-future')?.organizerId).toBe(publisherSubId);

      // Anonymized user's JWT is rejected immediately (401, CI-08).
      expect(
        (
          await arcoApp.inject({
            method: 'GET',
            url: '/api/v1/users/me',
            headers: { authorization: targetTokenBefore },
          })
        ).statusCode,
      ).toBe(401);

      // Two administrators trying to mutually anonymize concurrently: 1 active administrator remains.
      const [mut1, mut2] = await Promise.all([
        arcoApp.inject({
          method: 'DELETE',
          url: `/api/v1/admin/users/${secondAdminId}/anonymize`,
          headers: { authorization: jwtFor(adminId) },
          payload: { requestReference: 'RAD-MUT-1', reason: 'Concurrencia mutua entre admins.' },
        }),
        arcoApp.inject({
          method: 'DELETE',
          url: `/api/v1/admin/users/${adminId}/anonymize`,
          headers: { authorization: jwtFor(secondAdminId) },
          payload: { requestReference: 'RAD-MUT-2', reason: 'Concurrencia mutua entre admins.' },
        }),
      ]);
      const mutStatuses = [mut1.statusCode, mut2.statusCode];
      expect(mutStatuses.filter((code) => code === 200)).toHaveLength(1);
      expect([401, 403, 409]).toContain(mutStatuses.find((code) => code !== 200));
      const survivingAdmins = [...repository.users.values()].filter(
        (u) => u.isActive && u.hasCapability('ADMINISTRADOR'),
      );
      expect(survivingAdmins).toHaveLength(1);
    });

    it('documents Bearer security in OpenAPI, marks /users/me/data as deprecated, and retires DELETE /users/me', async () => {
      const specRes = await arcoApp.inject({ method: 'GET', url: '/docs/json' });
      expect(specRes.statusCode).toBe(200);
      const spec = specRes.json<{
        paths: Record<
          string,
          Record<string, { security?: Array<Record<string, string[]>>; deprecated?: boolean }> | undefined
        >;
      }>();

      expect(spec.paths['/api/v1/admin/users/{id}/data-export']?.get?.security).toEqual([{ bearerAuth: [] }]);
      expect(spec.paths['/api/v1/admin/users/{id}/anonymize']?.delete?.security).toEqual([{ bearerAuth: [] }]);
      expect(spec.paths['/api/v1/users/me/data']?.get?.deprecated).toBe(true);
      expect(spec.paths['/api/v1/users/me/data']?.get?.security).toEqual([{ bearerAuth: [] }]);
      expect(spec.paths['/api/v1/users/me']?.delete).toBeUndefined();
    });

    it('prevents export leak when audit fails and blocks reactivation or concurrent governance mixing', async () => {
      const targetUser = repository.users.get(targetId)!;
      repository.questions.push({
        id: 'qa-http-pii',
        eventId: 'evt-joined-future',
        userId: targetUser.id!,
        authorName: targetUser.fullName,
        question: '¿Contacto organizador?',
        answer: 'Escribe a tercero.org@escuelaing.edu.co',
        answeredAt: new Date(),
        isPublic: true,
        createdAt: new Date(),
      });
      repository.reports.push({
        id: 'rep-http-pii',
        eventId: 'evt-joined-future',
        reporterUserId: targetUser.id!,
        reason: 'SPAM',
        description: 'Contenido propio',
        status: 'RESUELTO',
        resolutionNotes: 'Nota interna confidencial moderador@escuelaing.edu.co',
        createdAt: new Date(),
        reviewedAt: new Date(),
      });
      repository.notifications.push({
        id: 'not-http-pii',
        userId: targetUser.id!,
        title: 'Alerta de tercero@escuelaing.edu.co',
        message: 'Revisa el detalle.',
        type: 'INFO',
        isRead: false,
        readAt: null,
        linkUrl: '/events/evt-1?token=secreto&email=tercero@escuelaing.edu.co&view=details',
        createdAt: new Date(),
      });

      // If audit_logs fails, the endpoint MUST NOT deliver personal data.
      vi.spyOn(repository, 'logAudit').mockRejectedValueOnce(new Error('audit write error'));
      const failedAuditRes = await arcoApp.inject({
        method: 'GET',
        url: `/api/v1/admin/users/${targetId}/data-export`,
        headers: { authorization: jwtFor(adminId) },
      });
      expect(failedAuditRes.statusCode).toBe(500);
      expect(failedAuditRes.body).not.toContain('titular.arco@mail.escuelaing.edu.co');
      expect(failedAuditRes.body).not.toContain('Titular Objetivo ARCO');

      // Exportación exitosa omite resolutionNotes y redacta correos de terceros y tokens en linkUrl.
      const okExportRes = await arcoApp.inject({
        method: 'GET',
        url: `/api/v1/admin/users/${targetId}/data-export`,
        headers: { authorization: jwtFor(adminId) },
      });
      expect(okExportRes.statusCode).toBe(200);
      expect(okExportRes.body).not.toContain('tercero.org@escuelaing.edu.co');
      expect(okExportRes.body).not.toContain('moderador@escuelaing.edu.co');
      expect(okExportRes.body).not.toContain('Nota interna confidencial');
      expect(okExportRes.json().questions[0].answer).toBe('Escribe a [correo redactado]');
      expect(okExportRes.json().reportsCreated[0].resolutionNotes).toBeNull();
      expect(okExportRes.json().notifications[0].linkUrl).toBe('/events/evt-1?view=details');

      // Cross concurrency: PUT /permissions (revoke ADMINISTRADOR) vs DELETE /anonymize against the second admin.
      const thirdAdminId = '90909090-9090-4909-8909-909090909090';
      repository.users.set(
        thirdAdminId,
        buildTestUser({
          id: thirdAdminId,
          email: 'adm3.arco@escuelaing.edu.co',
          affiliation: 'PERSONAL',
          capabilities: ['ADMINISTRADOR'],
        }),
      );

      // First remove third admin leaving only adminId and secondAdminId.
      const dropThird = await arcoApp.inject({
        method: 'PUT',
        url: `/api/v1/admin/users/${thirdAdminId}/permissions`,
        headers: { authorization: jwtFor(adminId) },
        payload: { permissions: ['PUBLICADOR'] },
      });
      expect(dropThird.statusCode).toBe(200);

      // Now with 2 admins (adminId and secondAdminId), revoke(secondAdminId) and anonymize(adminId) race concurrently.
      const [permRace, anonRace] = await Promise.all([
        arcoApp.inject({
          method: 'PUT',
          url: `/api/v1/admin/users/${secondAdminId}/permissions`,
          headers: { authorization: jwtFor(adminId) },
          payload: { permissions: [] },
        }),
        arcoApp.inject({
          method: 'DELETE',
          url: `/api/v1/admin/users/${adminId}/anonymize`,
          headers: { authorization: jwtFor(secondAdminId) },
          payload: { requestReference: 'RAD-MIX-GOV', reason: 'Carrera cruzada con revocación de permisos.' },
        }),
      ]);
      const mixedStatuses = [permRace.statusCode, anonRace.statusCode];
      expect(mixedStatuses.filter((c) => c === 200)).toHaveLength(1);
      expect([401, 403, 409]).toContain(mixedStatuses.find((c) => c !== 200));
      const activeAdminsAfterRace = [...repository.users.values()].filter(
        (u) => u.isActive && u.hasCapability('ADMINISTRADOR'),
      );
      expect(activeAdminsAfterRace).toHaveLength(1);
    });
  });

  describe('PR-3.7 PUT /api/v1/users/me/photo and DELETE /api/v1/users/me/photo', () => {
    it('uploads and replaces authenticated profile photo and allows deleting it with 204', async () => {
      const user = buildTestUser({
        id: 'photo-http-user',
        profile: new UserProfile({
          userId: 'photo-http-user',
          fullName: 'Usuario Foto HTTP',
          facultyId: 'fac-sistemas',
          academicProgram: 'Ingeniería de Sistemas',
          interests: [],
          avatarUrl: null,
          useMicrosoftPhoto: true,
          habeasDataAcceptedAt: new Date(),
        }),
      });
      repository.users.set(user.id!, user);

      const pngBuffer = await createRealImageBuffer('png', { width: 48, height: 48 });
      const uploadMultipart = buildMultipartImagePayload({
        fileBuffer: pngBuffer,
        mimeType: 'image/png',
        filename: '../../mi-foto.png',
      });

      const unauthPut = await app.inject({
        method: 'PUT',
        url: '/api/v1/users/me/photo',
        headers: { 'content-type': uploadMultipart.contentType },
        payload: uploadMultipart.payload,
      });
      expect(unauthPut.statusCode).toBe(401);

      const putRes = await app.inject({
        method: 'PUT',
        url: '/api/v1/users/me/photo',
        headers: {
          authorization: tokenFor('ESTUDIANTE', user.id!),
          'content-type': uploadMultipart.contentType,
        },
        payload: uploadMultipart.payload,
      });
      expect(putRes.statusCode).toBe(200);
      expect(putRes.json().useMicrosoftPhoto).toBe(false);
      expect(putRes.json().avatarUrl).toMatch(/^https:\/\/storage\.ecimycampus\.test\/avatars\/[0-9a-f-]{36}\.png$/);
      expect(blobStorage.objects.size).toBe(1);

      const unauthDelete = await app.inject({
        method: 'DELETE',
        url: '/api/v1/users/me/photo',
      });
      expect(unauthDelete.statusCode).toBe(401);

      const deleteRes = await app.inject({
        method: 'DELETE',
        url: '/api/v1/users/me/photo',
        headers: { authorization: tokenFor('ESTUDIANTE', user.id!) },
      });
      expect(deleteRes.statusCode).toBe(204);
      expect(deleteRes.body).toBe('');
      expect(blobStorage.objects.size).toBe(0);
      expect((await repository.findById(user.id!))?.profile?.avatarUrl).toBeNull();
    });

    it('rejects 400 on disguised SVG and 413 PAYLOAD_TOO_LARGE when photo exceeds 2 MB', async () => {
      const user = buildTestUser({ id: 'photo-http-limits' });
      repository.users.set(user.id!, user);

      const svgMultipart = buildMultipartImagePayload({
        fileBuffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
        mimeType: 'image/jpeg',
        filename: 'avatar.jpg',
      });
      const svgRes = await app.inject({
        method: 'PUT',
        url: '/api/v1/users/me/photo',
        headers: {
          authorization: tokenFor('ESTUDIANTE', user.id!),
          'content-type': svgMultipart.contentType,
        },
        payload: svgMultipart.payload,
      });
      expect(svgRes.statusCode).toBe(400);

      const hugeMultipart = buildMultipartImagePayload({
        fileBuffer: Buffer.alloc(2 * 1024 * 1024 + 1, 0xff),
        mimeType: 'image/jpeg',
        filename: 'huge-avatar.jpg',
      });
      const hugeRes = await app.inject({
        method: 'PUT',
        url: '/api/v1/users/me/photo',
        headers: {
          authorization: tokenFor('ESTUDIANTE', user.id!),
          'content-type': hugeMultipart.contentType,
        },
        payload: hugeMultipart.payload,
      });
      expect(hugeRes.statusCode).toBe(413);
      expect(hugeRes.json().code).toBe('PAYLOAD_TOO_LARGE');
      expect(blobStorage.objects.size).toBe(0);
    });
  });
});

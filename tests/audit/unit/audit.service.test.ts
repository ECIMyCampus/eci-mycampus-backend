import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '../../../src/shared/errors/app.exception';
import type { AuditActor } from '../../../src/modules/audit/services/audit.service';
import { AuditServiceImpl } from '../../../src/modules/audit/services/impl/audit.service.impl';
import type { IAuditRepository } from '../../../src/modules/audit/repositories/audit.repository';
import type { UserCapability } from '../../../src/shared/security/identity';

describe('AuditServiceImpl (PR-1.5C)', () => {
  it.each<[string, unknown]>([
    ['actor omitido (undefined)', undefined],
    ['actor null', null],
    ['ID como texto plano (bypass)', 'admin-1'],
    ['actor con id vacío', { id: '', permissions: ['ADMINISTRADOR'] }],
    ['actor sin permissions', { id: 'admin-1' }],
  ])('rechaza %s con ForbiddenException sin consultar el repositorio', async (_label, badActor) => {
    const findPaginated = vi.fn(async () => ({
      items: [],
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 1,
    }));
    const repository: IAuditRepository = { findPaginated };
    const service = new AuditServiceImpl(repository);

    await expect(
      service.listLogs({ page: 1, limit: 20 }, badActor as unknown as AuditActor),
    ).rejects.toThrow(ForbiddenException);
    expect(findPaginated).not.toHaveBeenCalled();
  });

  it.each<[string, UserCapability[], boolean]>([
    ['sin capacidades', [], false],
    ['solo PUBLICADOR', ['PUBLICADOR'], false],
    ['solo APROBADOR', ['APROBADOR'], false],
    ['PUBLICADOR + APROBADOR', ['PUBLICADOR', 'APROBADOR'], false],
    ['solo ADMINISTRADOR', ['ADMINISTRADOR'], true],
    ['APROBADOR + ADMINISTRADOR', ['APROBADOR', 'ADMINISTRADOR'], true],
    ['PUBLICADOR + ADMINISTRADOR', ['PUBLICADOR', 'ADMINISTRADOR'], true],
  ])('listLogs con %s -> permitido=%s', async (_label, permissions, allowed) => {
    const findPaginated = vi.fn(async () => ({
      items: [],
      total: 0,
      page: 1,
      limit: 20,
      totalPages: 1,
    }));
    const repository: IAuditRepository = { findPaginated };
    const service = new AuditServiceImpl(repository);
    const query = { page: 1, limit: 20 };

    if (allowed) {
      const result = await service.listLogs(query, { id: 'actor-1', permissions });
      expect(result.total).toBe(0);
      expect(findPaginated).toHaveBeenCalledWith(query);
    } else {
      await expect(service.listLogs(query, { id: 'actor-1', permissions })).rejects.toThrow(ForbiddenException);
      expect(findPaginated).not.toHaveBeenCalled();
    }
  });
});

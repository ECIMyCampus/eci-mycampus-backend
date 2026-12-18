import { describe, expect, it } from 'vitest';
import { buildApp } from '../../../src/app';
import { loadConfig } from '../../../src/config/env';
import {
  AUDIT_RETENTION_MS,
  AuditRetentionService,
  auditHttpModule,
  type IAuditRetentionRepository,
} from '../../../src/modules/audit';

interface StoredAuditRow {
  id: string;
  createdAt: Date;
}

class InMemoryAuditRetentionRepo implements IAuditRetentionRepository {
  failOnCallNumber: number | null = null;
  private callCount = 0;

  constructor(public rows: StoredAuditRow[]) {}

  async purgeExpiredAuditLogsBatch(cutoff: Date, batchSize: number): Promise<number> {
    this.callCount += 1;
    if (this.failOnCallNumber === this.callCount) {
      throw new Error('Transient PostgreSQL statement timeout');
    }

    const toDelete = this.rows
      .filter((row) => row.createdAt.getTime() < cutoff.getTime())
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, batchSize);

    const deleteSet = new Set(toDelete.map((r) => r.id));
    this.rows = this.rows.filter((row) => !deleteSet.has(row.id));
    return deleteSet.size;
  }
}

describe('AuditRetentionService (Job C - purge > 180 days)', () => {
  it('deletes strictly > 180-day records in batches, preserves exact boundary and recent history, and recovers after partial failure', async () => {
    const now = new Date('2026-12-20T12:00:00.000Z');
    const exactBoundary = new Date(now.getTime() - AUDIT_RETENTION_MS);

    const repo = new InMemoryAuditRetentionRepo([
      { id: 'old-1', createdAt: new Date(exactBoundary.getTime() - 10_000) },
      { id: 'old-2', createdAt: new Date(exactBoundary.getTime() - 5_000) },
      { id: 'old-3', createdAt: new Date(exactBoundary.getTime() - 1) },
      { id: 'boundary-exact', createdAt: exactBoundary },
      { id: 'recent-1', createdAt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1_000) },
    ]);

    // First attempt: batch 1 (2 records) commits; batch 2 fails transiently
    repo.failOnCallNumber = 2;
    const service = new AuditRetentionService(repo, { batchSize: 2 });

    await expect(service.purgeExpiredAuditLogs({ now })).rejects.toThrow(
      'Transient PostgreSQL statement timeout',
    );
    expect(repo.rows.map((r) => r.id)).toEqual(['old-3', 'boundary-exact', 'recent-1']);

    // Subsequent retry: deletes remaining expired rows without touching boundary or recent records
    repo.failOnCallNumber = null;
    const retryResult = await service.purgeExpiredAuditLogs({ now });
    expect(retryResult.cutoff.toISOString()).toBe(exactBoundary.toISOString());
    expect(retryResult.deletedCount).toBe(1);
    expect(retryResult.batchesProcessed).toBe(1);
    expect(retryResult.stoppedEarlyDueToLeaseOrAbort).toBe(false);
    expect(retryResult.completed).toBe(true);
    expect(repo.rows.map((r) => r.id)).toEqual(['boundary-exact', 'recent-1']);
  });

  it('exposes no HTTP DELETE endpoint on audit_logs even for ADMINISTRADOR', async () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/testdb',
      JWT_SECRET: 'secreto_jwt_suficiente_para_pruebas_unitarias',
    });
    const app = await buildApp(config, () => ({
      modules: [
        auditHttpModule({
          auditService: {
            async listLogs() {
              return { items: [], total: 0, page: 1, limit: 20, totalPages: 0 };
            },
          },
        }),
      ],
      verifyActorSession: async (userId) => ({
        id: userId,
        isActive: true,
        tokenVersion: 0,
        affiliation: 'PERSONAL',
        permissions: ['ADMINISTRADOR'],
      }),
      dispose: async () => {},
    }));

    try {
      const adminToken = app.jwt.sign({
        id: 'admin-1',
        role: 'ADMIN',
        affiliation: 'PERSONAL',
        permissions: ['ADMINISTRADOR'],
        tokenVersion: 0,
      });
      const resRead = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/audit-logs',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      const resCollection = await app.inject({
        method: 'DELETE',
        url: '/api/v1/admin/audit-logs',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      const resItem = await app.inject({
        method: 'DELETE',
        url: '/api/v1/admin/audit-logs/some-id',
        headers: { authorization: `Bearer ${adminToken}` },
      });

      expect(resRead.statusCode).toBe(200);
      expect(resCollection.statusCode).toBe(404);
      expect(resItem.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

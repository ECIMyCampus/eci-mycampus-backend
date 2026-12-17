import { describe, expect, it } from 'vitest';
import {
  AuthTokenCleanupService,
  type IAuthTokenCleanupRepository,
} from '../../../src/modules/auth';

interface RefreshTokenRecord {
  id: string;
  isRevoked: boolean;
  expiresAt: Date;
  absoluteExpiresAt: Date;
}

interface UserTokenRecord {
  id: string;
  passwordResetToken: string | null;
  passwordResetExpiresAt: Date | null;
  emailVerificationToken: string | null;
  emailVerificationExpiresAt: Date | null;
  tokenVersion: number;
}

class InMemoryAuthTokenCleanupRepo implements IAuthTokenCleanupRepository {
  constructor(
    public refreshTokens: RefreshTokenRecord[],
    public users: UserTokenRecord[],
  ) {}

  async deleteExpiredRefreshTokensBatch(now: Date, batchSize: number): Promise<number> {
    const expired = this.refreshTokens
      .filter((t) => t.expiresAt.getTime() <= now.getTime() || t.absoluteExpiresAt.getTime() <= now.getTime())
      .slice(0, batchSize);
    const ids = new Set(expired.map((t) => t.id));
    this.refreshTokens = this.refreshTokens.filter((t) => !ids.has(t.id));
    return ids.size;
  }

  async clearExpiredPasswordResetTokensBatch(now: Date, batchSize: number): Promise<number> {
    let count = 0;
    for (const user of this.users) {
      if (count >= batchSize) break;
      if (user.passwordResetExpiresAt && user.passwordResetExpiresAt.getTime() <= now.getTime()) {
        user.passwordResetToken = null;
        user.passwordResetExpiresAt = null;
        count += 1;
      }
    }
    return count;
  }

  async clearExpiredEmailVerificationTokensBatch(now: Date, batchSize: number): Promise<number> {
    let count = 0;
    for (const user of this.users) {
      if (count >= batchSize) break;
      if (user.emailVerificationExpiresAt && user.emailVerificationExpiresAt.getTime() <= now.getTime()) {
        user.emailVerificationToken = null;
        user.emailVerificationExpiresAt = null;
        count += 1;
      }
    }
    return count;
  }
}

describe('AuthTokenCleanupService (Job D · tokens expirados)', () => {
  it('limpia RefreshToken expirados y tokens reset/verificación vencidos sin tocar usuarios, tokenVersion ni tokens revocados vigentes', async () => {
    const now = new Date('2026-12-20T12:00:00.000Z');
    const repo = new InMemoryAuthTokenCleanupRepo(
      [
        {
          id: 'rt-expired-sliding',
          isRevoked: false,
          expiresAt: new Date('2026-12-20T11:59:59.000Z'),
          absoluteExpiresAt: new Date('2026-12-20T18:00:00.000Z'),
        },
        {
          id: 'rt-expired-absolute',
          isRevoked: false,
          expiresAt: new Date('2026-12-20T15:00:00.000Z'),
          absoluteExpiresAt: new Date('2026-12-20T12:00:00.000Z'),
        },
        {
          id: 'rt-revoked-unexpired-reuse-guard',
          isRevoked: true,
          expiresAt: new Date('2026-12-20T14:00:00.000Z'),
          absoluteExpiresAt: new Date('2026-12-20T18:00:00.000Z'),
        },
        {
          id: 'rt-active-valid',
          isRevoked: false,
          expiresAt: new Date('2026-12-20T14:00:00.000Z'),
          absoluteExpiresAt: new Date('2026-12-20T18:00:00.000Z'),
        },
      ],
      [
        {
          id: 'user-1',
          passwordResetToken: 'reset-expired',
          passwordResetExpiresAt: new Date('2026-12-20T11:00:00.000Z'),
          emailVerificationToken: 'verif-valid',
          emailVerificationExpiresAt: new Date('2026-12-20T13:00:00.000Z'),
          tokenVersion: 3,
        },
        {
          id: 'user-2',
          passwordResetToken: 'reset-valid',
          passwordResetExpiresAt: new Date('2026-12-20T12:30:00.000Z'),
          emailVerificationToken: 'verif-expired',
          emailVerificationExpiresAt: new Date('2026-12-20T12:00:00.000Z'),
          tokenVersion: 7,
        },
      ],
    );

    const service = new AuthTokenCleanupService(repo, { batchSize: 1 });
    const summary = await service.cleanupExpiredTokens({ now });

    expect(summary).toEqual({
      deletedRefreshTokensCount: 2,
      clearedPasswordResetTokensCount: 1,
      clearedEmailVerificationTokensCount: 1,
      totalCleanedCount: 4,
      batchesProcessed: 4,
      stoppedEarlyDueToLeaseOrAbort: false,
      completed: true,
    });

    expect(repo.refreshTokens.map((t) => t.id)).toEqual([
      'rt-revoked-unexpired-reuse-guard',
      'rt-active-valid',
    ]);
    expect(repo.users[0]).toMatchObject({
      id: 'user-1',
      passwordResetToken: null,
      passwordResetExpiresAt: null,
      emailVerificationToken: 'verif-valid',
      tokenVersion: 3,
    });
    expect(repo.users[1]).toMatchObject({
      id: 'user-2',
      passwordResetToken: 'reset-valid',
      emailVerificationToken: null,
      emailVerificationExpiresAt: null,
      tokenVersion: 7,
    });

    // Segunda ejecución inmediata es idempotente (0 cambios)
    const repeat = await service.cleanupExpiredTokens({ now });
    expect(repeat.totalCleanedCount).toBe(0);
  });
});

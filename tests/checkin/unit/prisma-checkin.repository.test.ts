import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { createCheckinModule } from '../../../src/modules/checkin/module';
import type { ICheckinRepository } from '../../../src/modules/checkin/repositories/checkin.repository';
import { PrismaCheckinRepository } from '../../../src/modules/checkin/repositories/prisma/prisma-checkin.repository';

describe('PrismaCheckinRepository & Check-in Module DI (PR-2.4)', () => {
  it('findRegistrationWithEventById returns mapped projection or null when not found', async () => {
    const startTime = new Date('2026-12-10T15:00:00.000Z');
    const endTime = new Date('2026-12-10T17:00:00.000Z');
    const findUnique = vi
      .fn()
      .mockResolvedValueOnce({
        id: 'reg-1',
        eventId: 'evt-1',
        userId: 'user-1',
        status: 'CONFIRMADA',
        event: {
          id: 'evt-1',
          title: 'Conferencia',
          organizerId: 'org-1',
          status: 'PUBLICADO',
          startTime,
          endTime,
          originalEndTime: endTime,
        },
      })
      .mockResolvedValueOnce(null);

    const prismaStub = {
      eventRegistration: { findUnique },
    } as unknown as PrismaClient;

    const repository = new PrismaCheckinRepository(prismaStub);
    const found = await repository.findRegistrationWithEventById('reg-1');
    expect(found).toEqual({
      id: 'reg-1',
      eventId: 'evt-1',
      userId: 'user-1',
      status: 'CONFIRMADA',
      event: {
        id: 'evt-1',
        title: 'Conferencia',
        organizerId: 'org-1',
        status: 'PUBLICADO',
        startTime,
        endTime,
        originalEndTime: endTime,
      },
    });
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: 'reg-1' },
      select: {
        id: true,
        eventId: true,
        userId: true,
        status: true,
        event: {
          select: {
            id: true,
            title: true,
            organizerId: true,
            status: true,
            startTime: true,
            endTime: true,
            originalEndTime: true,
          },
        },
      },
    });

    await expect(repository.findRegistrationWithEventById('missing')).resolves.toBeNull();
  });

  it('markAttendanceWithAudit conditionally updates and records CHECKIN_SCANNED inside the same transaction', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const auditCreate = vi.fn().mockResolvedValue({ id: 'audit-1' });
    const prismaStub = {
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<boolean>) =>
        cb({
          eventRegistration: { updateMany },
          auditLog: { create: auditCreate },
        }),
      ),
    } as unknown as PrismaClient;

    const repository = new PrismaCheckinRepository(prismaStub);
    const ok = await repository.markAttendanceWithAudit({
      registrationId: 'reg-1',
      eventId: 'evt-1',
      actorId: 'org-1',
      previousStatus: 'CONFIRMADA',
      ipAddress: '10.0.0.1',
    });

    expect(ok).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'reg-1', status: 'CONFIRMADA' },
      data: { status: 'ASISTIO' },
    });
    expect(auditCreate).toHaveBeenCalledWith({
      data: {
        actorId: 'org-1',
        action: 'CHECKIN_SCANNED',
        targetEntity: 'EventRegistration',
        targetId: 'reg-1',
        payload: {
          eventId: 'evt-1',
          previousStatus: 'CONFIRMADA',
          newStatus: 'ASISTIO',
        },
        ipAddress: '10.0.0.1',
        requestId: null,
        traceparent: null,
      },
    });
  });

  it('markAttendanceWithAudit returns false and skips audit logging if updateMany affects 0 rows', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const auditCreate = vi.fn();
    const prismaStub = {
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<boolean>) =>
        cb({
          eventRegistration: { updateMany },
          auditLog: { create: auditCreate },
        }),
      ),
    } as unknown as PrismaClient;

    const repository = new PrismaCheckinRepository(prismaStub);
    const ok = await repository.markAttendanceWithAudit({
      registrationId: 'reg-1',
      eventId: 'evt-1',
      actorId: 'org-1',
      previousStatus: 'CONFIRMADA',
      ipAddress: 'internal',
    });

    expect(ok).toBe(false);
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('markAttendanceWithAudit rolls back state change if auditLog.create fails inside $transaction and propagates query errors', async () => {
    let persistedStatus = 'CONFIRMADA';
    const updateMany = vi.fn(async ({ data }: { data: { status: string } }) => {
      persistedStatus = data.status;
      return { count: 1 };
    });
    const auditCreate = vi.fn().mockRejectedValue(new Error('Audit write aborted'));

    const prismaStub = {
      eventRegistration: {
        findUnique: vi.fn().mockRejectedValue(new Error('Registration read error')),
      },
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<boolean>) => {
        const snapshotStatus = persistedStatus;
        try {
          return await cb({
            eventRegistration: { updateMany },
            auditLog: { create: auditCreate },
          });
        } catch (error) {
          persistedStatus = snapshotStatus;
          throw error;
        }
      }),
      userProfile: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce({ fullName: 'Ana Pérez' })
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error('Profile read error')),
      },
    } as unknown as PrismaClient;

    const repository = new PrismaCheckinRepository(prismaStub);
    await expect(repository.findRegistrationWithEventById('reg-1')).rejects.toThrow(
      'Registration read error',
    );
    await expect(
      repository.markAttendanceWithAudit({
        registrationId: 'reg-1',
        eventId: 'evt-1',
        actorId: 'org-1',
        previousStatus: 'CONFIRMADA',
        ipAddress: 'internal',
      }),
    ).rejects.toThrow('Audit write aborted');

    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(persistedStatus).toBe('CONFIRMADA');

    await expect(repository.findAttendeeFullName('user-1')).resolves.toBe('Ana Pérez');
    await expect(repository.findAttendeeFullName('missing')).resolves.toBeNull();
    await expect(repository.findAttendeeFullName('err')).rejects.toThrow('Profile read error');
  });

  it('validates dependencies in createCheckinModule (explicit DI and fail-fast without prisma/repository)', () => {
    const mockRepo: ICheckinRepository = {
      findRegistrationWithEventById: vi.fn().mockResolvedValue(null),
      markAttendanceWithAudit: vi.fn().mockResolvedValue(false),
      findAttendeeFullName: vi.fn().mockResolvedValue(null),
    };

    const appModule = createCheckinModule({
      checkinRepository: mockRepo,
      hmacSecret: 'valid-secret-key-for-tests',
    });
    expect(appModule.prefix).toBe('/api/v1/checkin');

    expect(() =>
      createCheckinModule({
        hmacSecret: 'valid-secret-key-for-tests',
      }),
    ).toThrow('Checkin module requires either checkinRepository or prisma.');
  });
});

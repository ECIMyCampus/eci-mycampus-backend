import { describe, expect, it, vi } from 'vitest';
import {
  buildEventApprovedDraft,
  buildEventCancelledDrafts,
  buildEventExtendedDrafts,
  buildEventProposalSubmittedDrafts,
  buildEventRejectedDraft,
  buildEventRescheduledDrafts,
  buildOrganizerDeactivatedAlertDrafts,
  buildQaNewQuestionDraft,
  buildQaQuestionAnsweredDraft,
  buildRegistrationCancelledDraft,
  buildRegistrationConfirmedDraft,
  buildReportThresholdAlertDrafts,
  buildVerificationNotificationDraft,
} from '../../src/shared/application/event-notification-payloads';
import {
  buildNotificationIdempotencyKey,
  sha256Short,
} from '../../src/shared/application/outbox';
import { TransactionContext } from '../../src/shared/application/unit-of-work';
import {
  InvalidTransactionContextError,
  createPrismaUnitOfWork,
  runInPrismaTransaction,
  unwrapTransactionClient,
} from '../../src/shared/persistence/prisma-transaction';

class ForgedTransactionContext extends TransactionContext {}

describe('Opaque TransactionContext & WeakMap Runtime Registry (PR-3.3)', () => {
  it('rechaza en runtime subclases falsificadas y objetos planos haciéndose pasar por TransactionContext', async () => {
    const forgedSubclass = new ForgedTransactionContext();
    const plainFake = {} as unknown as TransactionContext;
    const nullFake = null as unknown as TransactionContext;

    expect(() => unwrapTransactionClient(forgedSubclass)).toThrow(InvalidTransactionContextError);
    expect(() => unwrapTransactionClient(plainFake)).toThrow(InvalidTransactionContextError);
    expect(() => unwrapTransactionClient(nullFake)).toThrow(InvalidTransactionContextError);
  });

  it('permite desenrollar el cliente exacto durante el ciclo activo y rechaza su reutilización tras commit o rollback', async () => {
    const fakeTxClient = { queryMarker: 'tx-42' };
    const uow = createPrismaUnitOfWork({
      $transaction: async <T>(fn: (tx: typeof fakeTxClient) => Promise<T>) => fn(fakeTxClient),
    });

    let leakedToken: TransactionContext | undefined;

    await uow.execute(async (tx) => {
      leakedToken = tx;
      expect(unwrapTransactionClient(tx)).toBe(fakeTxClient);
      expect(Object.isFrozen(tx)).toBe(true);
      return 'ok';
    });

    expect(leakedToken).toBeDefined();
    expect(() => unwrapTransactionClient(leakedToken!)).toThrow(InvalidTransactionContextError);

    let rolledBackToken: TransactionContext | undefined;
    await expect(
      uow.execute(async (tx) => {
        rolledBackToken = tx;
        expect(unwrapTransactionClient(tx)).toBe(fakeTxClient);
        throw new Error('forced abort');
      }),
    ).rejects.toThrow('forced abort');

    expect(rolledBackToken).toBeDefined();
    expect(() => unwrapTransactionClient(rolledBackToken!)).toThrow(InvalidTransactionContextError);
  });

  it('runInPrismaTransaction reutiliza el TransactionContext activo sin abrir subtransacciones y abre TX si tx=undefined', async () => {
    const txMarker = { kind: 'inner-tx' };
    const standaloneTx = { kind: 'standalone-tx' };
    const txSpy = vi.fn();
    const client = {
      $transaction: async <T>(fn: (tx: typeof standaloneTx) => Promise<T>) => {
        txSpy();
        return fn(standaloneTx);
      },
    };
    const uow = createPrismaUnitOfWork({
      $transaction: async <T>(fn: (tx: typeof txMarker) => Promise<T>) => fn(txMarker),
    });

    await uow.execute(async (tx) => {
      const seen = await runInPrismaTransaction(client, tx, async (db) => db);
      expect(seen).toBe(txMarker);
    });
    expect(txSpy).not.toHaveBeenCalled();

    const outsideSeen = await runInPrismaTransaction(client, undefined, async (db) => db);
    expect(outsideSeen).toBe(standaloneTx);
    expect(txSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Deterministic Idempotency Key Builders (PR-3.3)', () => {
  it('genera claves idénticas e independientes del momento de ejecución usando únicamente estado persistido', () => {
    expect(() =>
      buildNotificationIdempotencyKey({
        eventType: 'EVENT_APPROVED',
        scopeId: 'evt-1',
        recipientId: 'user-1',
        discriminant: '  ',
      }),
    ).toThrow();

    const a1 = buildEventApprovedDraft({
      eventId: 'evt-1',
      eventTitle: 'Feria',
      organizer: { id: 'org-1', email: 'org@escuelaing.edu.co' },
      stateVersion: 2,
    });
    const a2 = buildEventApprovedDraft({
      eventId: 'evt-1',
      eventTitle: 'Feria',
      organizer: { id: 'org-1', email: 'org@escuelaing.edu.co' },
      stateVersion: 2,
    });
    const aNextVersion = buildEventApprovedDraft({
      eventId: 'evt-1',
      eventTitle: 'Feria',
      organizer: { id: 'org-1', email: 'org@escuelaing.edu.co' },
      stateVersion: 3,
    });
    expect(a1.idempotencyKey).toBe(a2.idempotencyKey);
    expect(a1.idempotencyKey).not.toBe(aNextVersion.idempotencyKey);

    const reg1 = buildRegistrationConfirmedDraft({
      registrationId: 'reg-1',
      eventId: 'evt-1',
      eventTitle: 'Feria',
      userId: 'usr-1',
      userEmail: 'usr@mail.escuelaing.edu.co',
      cycleCount: 1,
    });
    const regCancel1 = buildRegistrationCancelledDraft({
      registrationId: 'reg-1',
      eventId: 'evt-1',
      eventTitle: 'Feria',
      userId: 'usr-1',
      userEmail: 'usr@mail.escuelaing.edu.co',
      cycleCount: 1,
    });
    const reg2 = buildRegistrationConfirmedDraft({
      registrationId: 'reg-1',
      eventId: 'evt-1',
      eventTitle: 'Feria',
      userId: 'usr-1',
      userEmail: 'usr@mail.escuelaing.edu.co',
      cycleCount: 2,
    });
    expect(reg1.idempotencyKey).not.toBe(regCancel1.idempotencyKey);
    expect(reg1.idempotencyKey).not.toBe(reg2.idempotencyKey);

    const verifyReg = buildVerificationNotificationDraft({
      userId: 'usr-1',
      email: 'a@mail.escuelaing.edu.co',
      verificationToken: 'tok-1',
      mode: 'register',
    });
    const verifyResend1 = buildVerificationNotificationDraft({
      userId: 'usr-1',
      email: 'a@mail.escuelaing.edu.co',
      verificationToken: 'tok-2',
      mode: 'resend',
    });
    const verifyResend1Repeat = buildVerificationNotificationDraft({
      userId: 'usr-1',
      email: 'a@mail.escuelaing.edu.co',
      verificationToken: 'tok-2',
      mode: 'resend',
    });
    const verifyResend2 = buildVerificationNotificationDraft({
      userId: 'usr-1',
      email: 'a@mail.escuelaing.edu.co',
      verificationToken: 'tok-3',
      mode: 'resend',
    });
    expect(verifyReg.idempotencyKey).toBe('mc:v1:EMAIL_VERIFICATION:usr-1:usr-1:register');
    expect(verifyResend1.idempotencyKey).toBe(verifyResend1Repeat.idempotencyKey);
    expect(verifyResend1.idempotencyKey).toContain(sha256Short('tok-2'));
    expect(verifyResend1.idempotencyKey).not.toBe(verifyResend2.idempotencyKey);

    const endTime = new Date('2026-12-20T18:00:00.000Z');
    const extended = buildEventExtendedDrafts({
      eventId: 'evt-1',
      eventTitle: 'Feria',
      newEndTime: endTime,
      recipients: [
        { id: 'u1', email: 'u1@mail.escuelaing.edu.co' },
        { id: 'u1', email: null },
      ],
    });
    expect(extended).toHaveLength(1);
    expect(extended[0]!.idempotencyKey).toBe('mc:v1:EVENT_EXTENDED:evt-1:u1:2026-12-20T18:00:00.000Z');

    const rescheduled = buildEventRescheduledDrafts({
      eventId: 'evt-1',
      eventTitle: 'Feria',
      startTime: new Date('2026-12-20T14:00:00.000Z'),
      endTime,
      buildingId: 'BLQ-A',
      specificLocation: 'Salón 101',
      modality: 'PRESENCIAL',
      stateVersion: 4,
      recipients: [{ id: 'u1', email: null }],
    });
    expect(rescheduled[0]!.channel).toBe('IN_APP');
    expect(rescheduled[0]!.idempotencyKey).toBe('mc:v1:EVENT_RESCHEDULED:evt-1:u1:sv4');

    const submitted = buildEventProposalSubmittedDrafts({
      eventId: 'evt-1',
      eventTitle: 'Feria',
      stateVersion: 1,
      approvers: [{ id: 'apr-1', email: 'apr@escuelaing.edu.co' }],
    });
    expect(submitted[0]!.idempotencyKey).toBe('mc:v1:EVENT_PROPOSAL_SUBMITTED:evt-1:apr-1:sv1');

    const rejected = buildEventRejectedDraft({
      eventId: 'evt-1',
      eventTitle: 'Feria',
      organizer: { id: 'org-1', email: 'org@escuelaing.edu.co' },
      reason: 'Falta detalle de seguridad',
      stateVersion: 2,
    });
    expect(rejected.idempotencyKey).toBe('mc:v1:EVENT_REJECTED:evt-1:org-1:sv2');

    const cancelled = buildEventCancelledDrafts({
      eventId: 'evt-1',
      eventTitle: 'Feria',
      reason: 'Fuerza mayor',
      recipients: [{ id: 'u1', email: 'u1@mail.escuelaing.edu.co' }],
    });
    expect(cancelled[0]!.idempotencyKey).toBe('mc:v1:EVENT_CANCELLED:evt-1:u1:terminal');

    const reports = buildReportThresholdAlertDrafts({
      eventId: 'evt-1',
      eventTitle: 'Feria',
      reportCount: 3,
      triggeringReportId: 'rep-3',
      approvers: [{ id: 'apr-1', email: 'apr@escuelaing.edu.co' }],
    });
    expect(reports[0]!.idempotencyKey).toBe('mc:v1:EVENT_REPORT_THRESHOLD_REACHED:evt-1:apr-1:report:rep-3');

    const qNew = buildQaNewQuestionDraft({
      questionId: 'q-1',
      eventId: 'evt-1',
      eventTitle: 'Feria',
      organizer: { id: 'org-1', email: 'org@escuelaing.edu.co' },
    });
    expect(qNew.idempotencyKey).toBe('mc:v1:QA_NEW_QUESTION:q-1:org-1:created');

    const qAns = buildQaQuestionAnsweredDraft({
      questionId: 'q-1',
      eventId: 'evt-1',
      eventTitle: 'Feria',
      answer: 'Sí, en auditorio.',
      author: { id: 'u-1', email: 'u@mail.escuelaing.edu.co' },
    });
    expect(qAns.idempotencyKey).toBe(`mc:v1:QA_QUESTION_ANSWERED:q-1:u-1:${sha256Short('Sí, en auditorio.')}`);

    const deact = buildOrganizerDeactivatedAlertDrafts({
      deactivatedUserId: 'org-1',
      tokenVersion: 5,
      revertedEvents: [{ id: 'evt-1', title: 'Feria' }],
      recipients: [{ id: 'apr-1', email: 'apr@escuelaing.edu.co' }],
    });
    expect(deact[0]!.idempotencyKey).toBe(
      'mc:v1:USER_ORGANIZER_DEACTIVATED_ALERT:org-1:evt-1:apr-1:tv5',
    );
  });

  it('PR-3.5: formatea horarios en America/Bogota (CI-06/D-11) y omite outbox en destinatarios sin correo', () => {
    const startTime = new Date('2026-12-20T18:30:00.000Z'); // 20/12/2026, 1:30 p. m. (America/Bogota)
    const endTime = new Date('2026-12-20T20:00:00.000Z'); // 20/12/2026, 3:00 p. m. (America/Bogota)

    const confirmedWithSchedule = buildRegistrationConfirmedDraft({
      registrationId: 'reg-b1',
      eventId: 'evt-b1',
      eventTitle: 'Seminario IA',
      userId: 'u-b1',
      userEmail: 'u@mail.escuelaing.edu.co',
      cycleCount: 1,
      startTime,
      endTime,
      specificLocation: 'Auditorio Fundadores',
    });
    expect(confirmedWithSchedule.createOutbox).toBe(true);
    expect(confirmedWithSchedule.message).toContain('20/12/2026, 1:30 p. m. (America/Bogota)');
    expect(confirmedWithSchedule.message).toContain('Auditorio Fundadores');
    expect(confirmedWithSchedule.message).not.toContain('18:30:00.000Z');

    const confirmedNoEmail = buildRegistrationConfirmedDraft({
      registrationId: 'reg-b2',
      eventId: 'evt-b1',
      eventTitle: 'Seminario IA',
      userId: 'u-b2',
      userEmail: null,
      cycleCount: 1,
    });
    expect(confirmedNoEmail.channel).toBe('IN_APP');
    expect(confirmedNoEmail.createOutbox).toBe(false);

    const extended = buildEventExtendedDrafts({
      eventId: 'evt-b1',
      eventTitle: 'Seminario IA',
      newEndTime: endTime,
      recipients: [{ id: 'u-b1', email: 'u@mail.escuelaing.edu.co' }],
    });
    expect(extended[0]!.message).toContain('20/12/2026, 3:00 p. m. (America/Bogota)');
    expect(extended[0]!.message).not.toContain('20:00:00.000Z');
    expect(extended[0]!.idempotencyKey).toBe('mc:v1:EVENT_EXTENDED:evt-b1:u-b1:2026-12-20T20:00:00.000Z');

    const rescheduled = buildEventRescheduledDrafts({
      eventId: 'evt-b1',
      eventTitle: 'Seminario IA',
      startTime,
      endTime,
      buildingId: 'bld-1',
      specificLocation: 'Sala B-204',
      modality: 'PRESENCIAL',
      stateVersion: 3,
      recipients: [
        { id: 'u-b1', email: 'u@mail.escuelaing.edu.co' },
        { id: 'u-b2', email: null },
      ],
    });
    expect(rescheduled[0]!.createOutbox).toBe(true);
    expect(rescheduled[0]!.message).toContain('20/12/2026, 1:30 p. m. (America/Bogota)');
    expect(rescheduled[0]!.message).toContain('20/12/2026, 3:00 p. m. (America/Bogota)');
    expect(rescheduled[0]!.message).toContain('Sala B-204');
    expect(rescheduled[1]!.channel).toBe('IN_APP');
    expect(rescheduled[1]!.createOutbox).toBe(false);

    const cancelled = buildEventCancelledDrafts({
      eventId: 'evt-b1',
      eventTitle: 'Seminario IA',
      reason: 'Mantenimiento eléctrico urgente',
      startTime,
      recipients: [{ id: 'u-b1', email: 'u@mail.escuelaing.edu.co' }],
    });
    expect(cancelled[0]!.message).toContain('Motivo: Mantenimiento eléctrico urgente');
    expect(cancelled[0]!.message).toContain('20/12/2026, 1:30 p. m. (America/Bogota)');

    expect(() =>
      buildEventCancelledDrafts({
        eventId: 'evt-b1',
        eventTitle: 'Seminario IA',
        reason: '   ',
        startTime,
        recipients: [{ id: 'u-b1', email: 'u@mail.escuelaing.edu.co' }],
      }),
    ).toThrow(/non-empty cancellation reason/i);
  });
});

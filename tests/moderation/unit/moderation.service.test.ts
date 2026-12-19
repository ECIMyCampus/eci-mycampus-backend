import { describe, expect, it, beforeEach, vi } from 'vitest';
import type { ITransactionalOutboxWriter, TransactionalNotificationDraft } from '../../../src/shared/application/outbox';
import { createPrismaUnitOfWork } from '../../../src/shared/persistence/prisma-transaction';
import { ModerationServiceImpl } from '../../../src/modules/moderation/services/impl/moderation.service.impl';
import { InMemoryModerationRepository } from '../support/fixtures';
import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../src/shared/errors/app.exception';
import type { IEventRepository } from '../../../src/modules/events';
import type { ModerationActor } from '../../../src/modules/moderation/services/moderation.service';
import { buildEvent } from '../../events/support/fixtures';

const approver: ModerationActor = { id: 'moderator-1', permissions: ['APROBADOR'] };
const ownerApprover: ModerationActor = { id: 'u1', permissions: ['APROBADOR'] };
const pureAdmin: ModerationActor = { id: 'admin-1', permissions: ['ADMINISTRADOR'] };
const publisherOnly: ModerationActor = { id: 'pub-1', permissions: ['PUBLICADOR'] };

const FUTURE_BASE = new Date(Date.now() + 7 * 86_400_000);
const isoAfter = (offsetMs: number) => new Date(FUTURE_BASE.getTime() + offsetMs).toISOString();

describe('ModerationService (Unit)', () => {
  let repository: InMemoryModerationRepository;
  let eventRepository: IEventRepository;
  let service: ModerationServiceImpl;

  beforeEach(() => {
    repository = new InMemoryModerationRepository();
    eventRepository = {
      findById: async () => null,
      findRadar: async () => [],
      create: async (e) => e,
      update: async (_id, e) => e,
      updateStatus: async (e) => e,
      transitionStatus: async () => true,
      countPendingProposalsByOrganizer: async () => 0,
      findOverlappingEvents: async () => [],
      findByOrganizer: async () => [],
    };
    const defaultUow = createPrismaUnitOfWork({ $transaction: async (fn) => fn({}) });
    const defaultOutboxWriter: ITransactionalOutboxWriter = {
      enqueue: vi.fn().mockResolvedValue(undefined),
      enqueueBatch: vi.fn().mockResolvedValue(undefined),
      cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
    };
    service = new ModerationServiceImpl(repository, eventRepository, undefined, defaultUow, defaultOutboxWriter);
  });

  describe('getSummary', () => {
    it('computes pending proposal and report counters accurately', async () => {
      repository.proposals = [
        {
          id: 'prop-1',
          title: 'Charla IA',
          description: 'Desc',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Juan',
          buildingId: 'BLQ-A',
          specificLocation: 'A-201',
          startTime: isoAfter(0),
          endTime: isoAfter(7_200_000),
          status: 'PENDIENTE_APROBACION',
          createdAt: new Date().toISOString(),
          urgency: 'NORMAL',
        },
      ];
      repository.reports = [
        {
          id: 'rep-1',
          eventId: 'evt-1',
          reporterUserId: 'u2',
          reason: 'SPAM',
          description: 'Contenido spam',
          status: 'RECIBIDO',
          reviewedBy: null,
          reviewedAt: null,
          resolutionNotes: null,
          createdAt: new Date().toISOString(),
        },
      ];

      const summary = await service.getSummary(approver);
      expect(summary.pendingProposalsCount).toBe(1);
      expect(summary.openReportsCount).toBe(1);

      await expect(service.getSummary(pureAdmin)).rejects.toThrow(ForbiddenException);
      await expect(service.getPendingProposals({ page: 1, limit: 20 }, pureAdmin)).rejects.toThrow(ForbiddenException);
      await expect(service.getProposalById('prop-1', publisherOnly)).rejects.toThrow(ForbiddenException);
      await expect(service.getReports({}, pureAdmin)).rejects.toThrow(ForbiddenException);
      await expect(service.getReportById('rep-1', publisherOnly)).rejects.toThrow(ForbiddenException);
    });
  });

  describe('approveProposal', () => {
    beforeEach(() => {
      repository.proposals = [
        {
          id: 'prop-1',
          title: 'Torneo Ajedrez',
          description: 'Torneo interfacultades',
          category: 'DEPORTIVO',
          organizerId: 'u1',
          organizerName: 'Pedro',
          buildingId: 'BLQ-B',
          specificLocation: 'B-101',
          startTime: isoAfter(0),
          endTime: isoAfter(7_200_000),
          status: 'PENDIENTE_APROBACION',
          createdAt: new Date().toISOString(),
          urgency: 'NORMAL',
        },
      ];
    });

    it('approves the proposal and writes immutable audit log (RN-019)', async () => {
      await service.approveProposal('prop-1', approver, '127.0.0.1');

      const proposal = await repository.findProposalById('prop-1');
      expect(proposal?.status).toBe('PUBLICADO');
      expect(repository.audits).toHaveLength(1);
      expect(repository.audits[0]).toMatchObject({
        actorId: 'moderator-1',
        action: 'PROPOSAL_APPROVED',
        targetEntity: 'Event',
        targetId: 'prop-1',
      });
    });

    it('rejects with 403 when approver is the owner (anti self-approval) or lacks APROBADOR', async () => {
      await expect(service.approveProposal('prop-1', ownerApprover, '127.0.0.1')).rejects.toThrow(ForbiddenException);
      await expect(service.approveProposal('prop-1', pureAdmin, '127.0.0.1')).rejects.toThrow(ForbiddenException);
      await expect(service.approveProposal('prop-1', publisherOnly, '127.0.0.1')).rejects.toThrow(ForbiddenException);

      const proposal = await repository.findProposalById('prop-1');
      expect(proposal?.status).toBe('PENDIENTE_APROBACION');
      expect(repository.audits).toHaveLength(0);
    });

    it('hides BORRADOR proposals (404) and rejects with 409 if the proposal is not pending', async () => {
      repository.proposals.push({
        ...repository.proposals[0],
        id: 'prop-draft',
        status: 'BORRADOR',
      });
      repository.proposals.push({
        ...repository.proposals[0],
        id: 'prop-published',
        status: 'PUBLICADO',
      });

      await expect(service.getProposalById('prop-draft', approver)).rejects.toThrow(ResourceNotFoundException);
      await expect(service.approveProposal('prop-draft', approver, '127.0.0.1')).rejects.toThrow(
        ResourceNotFoundException,
      );
      await expect(service.approveProposal('prop-published', approver, '127.0.0.1')).rejects.toThrow(ConflictException);
    });

    it('RF-APR-03: rejects approval with BusinessRuleException when a preventive spatial conflict is detected', async () => {
      eventRepository.findOverlappingEvents = async () => [
        buildEvent({
          id: 'evt-existing',
          title: 'Clase Magistral',
          buildingId: 'BLQ-B',
          specificLocation: 'B-101',
        }),
      ];

      await expect(service.approveProposal('prop-1', approver, '127.0.0.1')).rejects.toThrow(BusinessRuleException);
      expect(repository.audits).toHaveLength(0);
    });
  });

  describe('rejectProposal', () => {
    beforeEach(() => {
      repository.proposals = [
        {
          id: 'prop-1',
          title: 'Fiesta No Autorizada',
          description: 'Música alta',
          category: 'CULTURAL',
          organizerId: 'u1',
          organizerName: 'Estudiante',
          buildingId: 'BLQ-C',
          specificLocation: 'Plaza',
          startTime: isoAfter(3_600_000),
          endTime: isoAfter(14_400_000),
          status: 'PENDIENTE_APROBACION',
          createdAt: new Date().toISOString(),
          urgency: 'NORMAL',
        },
      ];
    });

    it('requires justified reason >= 10 characters (RF-APR-02)', async () => {
      await expect(service.rejectProposal('prop-1', 'No va', approver, '127.0.0.1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects with 403 when rejector is the owner or lacks APROBADOR', async () => {
      await expect(
        service.rejectProposal(
          'prop-1',
          'Motivo suficientemente largo para rechazo no permitido.',
          ownerApprover,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.rejectProposal(
          'prop-1',
          'Motivo suficientemente largo para administrador sin capacidad.',
          pureAdmin,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('formally rejects and creates an audit log entry (RN-019)', async () => {
      await service.rejectProposal(
        'prop-1',
        'El evento incumple el manual de convivencia y políticas de campus.',
        approver,
        '127.0.0.1',
      );

      const proposal = await repository.findProposalById('prop-1');
      expect(proposal?.status).toBe('RECHAZADO');
      expect(repository.audits[0].action).toBe('PROPOSAL_REJECTED');
    });
  });

  describe('resolveReport', () => {
    beforeEach(() => {
      repository.reports = [
        {
          id: 'rep-1',
          eventId: 'evt-100',
          reporterUserId: 'u2',
          reason: 'LENGUAJE_INAPROPIADO',
          description: 'Contenido ofensivo en el póster',
          status: 'RECIBIDO',
          reviewedBy: null,
          reviewedAt: null,
          resolutionNotes: null,
          createdAt: new Date().toISOString(),
        },
      ];
    });

    it('RF-REP-02: DAR_DE_BAJA_EVENTO cancels the reported event and logs audit', async () => {
      await service.resolveReport(
        'rep-1',
        {
          action: 'DAR_DE_BAJA_EVENTO',
          resolutionNotes: 'Violación confirmada de las normas de respeto institucional.',
        },
        approver,
        '127.0.0.1',
      );

      const report = await repository.findReportById('rep-1');
      expect(report?.status).toBe('RESUELTO');
      expect(repository.cancelledEvents).toContainEqual({
        eventId: 'evt-100',
        reason: 'Violación confirmada de las normas de respeto institucional.',
      });
      expect(repository.audits[0].action).toBe('EVENT_TAKEN_DOWN_BY_MODERATION');
    });

    it('RF-REP-02: DESESTIMAR dismisses the report without cancelling the event', async () => {
      await service.resolveReport(
        'rep-1',
        {
          action: 'DESESTIMAR',
          resolutionNotes: 'No se encontraron infracciones tras revisar el evento.',
        },
        approver,
        '127.0.0.1',
      );

      const report = await repository.findReportById('rep-1');
      expect(report?.status).toBe('DESESTIMADO');
      expect(repository.cancelledEvents).toHaveLength(0);
      expect(repository.audits[0].action).toBe('REPORT_DISMISSED');

      await expect(
        service.resolveReport(
          'rep-1',
          { action: 'DESESTIMAR', resolutionNotes: 'Intento duplicado sobre denuncia ya cerrada.' },
          approver,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('rejects with 403 when report resolver lacks APROBADOR capability', async () => {
      await expect(
        service.resolveReport(
          'rep-1',
          { action: 'DESESTIMAR', resolutionNotes: 'Administrador puro no puede moderar denuncias.' },
          pureAdmin,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects DAR_DE_BAJA_EVENTO with 409 if event is already CANCELADO or ARCHIVADO and 404 if missing, keeping report open for DESESTIMAR', async () => {
      repository.eventStatuses.set('evt-100', 'CANCELADO');
      await expect(
        service.resolveReport(
          'rep-1',
          { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: 'Evento ya estaba cancelado antes.' },
          approver,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ConflictException);
      expect((await repository.findReportById('rep-1'))?.status).toBe('RECIBIDO');
      expect(repository.audits).toHaveLength(0);

      repository.eventStatuses.set('evt-100', 'ARCHIVADO');
      await expect(
        service.resolveReport(
          'rep-1',
          { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: 'Evento archivado es inmutable.' },
          approver,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ConflictException);
      expect((await repository.findReportById('rep-1'))?.status).toBe('RECIBIDO');
      expect(repository.audits).toHaveLength(0);

      // By contrast, DESESTIMAR can close the report without altering the terminal event.
      await service.resolveReport(
        'rep-1',
        { action: 'DESESTIMAR', resolutionNotes: 'El evento ya fue cerrado o archivado.' },
        approver,
        '127.0.0.1',
      );
      expect((await repository.findReportById('rep-1'))?.status).toBe('DESESTIMADO');

      repository.reports.push({
        id: 'rep-missing',
        eventId: 'evt-deleted',
        reporterUserId: 'u2',
        reason: 'SPAM',
        description: null,
        status: 'RECIBIDO',
        reviewedBy: null,
        reviewedAt: null,
        resolutionNotes: null,
        createdAt: new Date().toISOString(),
      });
      repository.deletedEventIds.add('evt-deleted');
      await expect(
        service.resolveReport(
          'rep-missing',
          { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: 'Evento no existe al ejecutar baja.' },
          approver,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ResourceNotFoundException);
      expect((await repository.findReportById('rep-missing'))?.status).toBe('RECIBIDO');
    });
  });

  describe('atomic transitions under concurrency', () => {
    it('guarantees two concurrent requests (approve vs reject) cannot overwrite the decision and respond 409 to the second', async () => {
      repository.proposals = [
        {
          id: 'prop-race',
          title: 'Carrera de Moderación',
          description: 'Prueba concurrente',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Juan',
          buildingId: 'BLQ-A',
          specificLocation: 'A-101',
          startTime: isoAfter(0),
          endTime: isoAfter(7_200_000),
          status: 'PENDIENTE_APROBACION',
          createdAt: new Date().toISOString(),
          urgency: 'NORMAL',
        },
      ];

      // Force both concurrent requests to observe PENDIENTE_APROBACION during read before reaching atomic update.
      const originalFind = repository.findProposalById.bind(repository);
      let reads = 0;
      let releaseReads!: () => void;
      const bothRead = new Promise<void>((resolve) => {
        releaseReads = resolve;
      });
      repository.findProposalById = async (id: string) => {
        const found = await originalFind(id);
        reads += 1;
        if (reads === 2) {
          releaseReads();
        }
        await bothRead;
        return found ? { ...found } : null;
      };

      const approverTwo: ModerationActor = { id: 'moderator-2', permissions: ['APROBADOR'] };
      const results = await Promise.allSettled([
        service.approveProposal('prop-race', approver, '127.0.0.1'),
        service.rejectProposal('prop-race', 'Motivo de rechazo concurrente válido.', approverTwo, '127.0.0.2'),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(ConflictException);
      expect(['PUBLICADO', 'RECHAZADO']).toContain(repository.proposals[0].status);
      expect(repository.audits).toHaveLength(1);
      expect(repository.audits[0].action).toBe(
        repository.proposals[0].status === 'PUBLICADO' ? 'PROPOSAL_APPROVED' : 'PROPOSAL_REJECTED',
      );
    });

    it('prevents 409 overwrite and duplicate audit between two simultaneous approvals', async () => {
      repository.proposals = [
        {
          id: 'prop-race-approve',
          title: 'Doble Aprobación Simultánea',
          description: 'Carrera de aprobación concurrente',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Juan',
          buildingId: 'BLQ-A',
          specificLocation: 'A-105',
          startTime: isoAfter(86_400_000),
          endTime: isoAfter(86_400_000 + 7_200_000),
          status: 'PENDIENTE_APROBACION',
          createdAt: new Date().toISOString(),
          urgency: 'NORMAL',
        },
      ];

      const originalFind = repository.findProposalById.bind(repository);
      let reads = 0;
      let releaseReads!: () => void;
      const bothRead = new Promise<void>((resolve) => {
        releaseReads = resolve;
      });
      repository.findProposalById = async (id: string) => {
        const found = await originalFind(id);
        reads += 1;
        if (reads === 2) {
          releaseReads();
        }
        await bothRead;
        return found ? { ...found } : null;
      };

      const approverTwo: ModerationActor = { id: 'moderator-2', permissions: ['APROBADOR'] };
      const results = await Promise.allSettled([
        service.approveProposal('prop-race-approve', approver, '10.0.0.1'),
        service.approveProposal('prop-race-approve', approverTwo, '10.0.0.2'),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(ConflictException);
      expect(repository.proposals[0].status).toBe('PUBLICADO');
      expect(repository.audits).toHaveLength(1);
      expect(repository.audits[0].actorId).toBe('moderator-1');
    });

    it('prevents 409 overwrite between two concurrent rejections or approvals on the same proposal', async () => {
      repository.proposals = [
        {
          id: 'prop-race-2',
          title: 'Doble Dictamen',
          description: 'Prueba concurrente doble',
          category: 'CULTURAL',
          organizerId: 'u1',
          organizerName: 'Juan',
          buildingId: 'BLQ-B',
          specificLocation: 'B-202',
          startTime: isoAfter(43_200_000),
          endTime: isoAfter(43_200_000 + 7_200_000),
          status: 'PENDIENTE_APROBACION',
          createdAt: new Date().toISOString(),
          urgency: 'NORMAL',
        },
      ];

      const originalFind = repository.findProposalById.bind(repository);
      let reads = 0;
      let releaseReads!: () => void;
      const bothRead = new Promise<void>((resolve) => {
        releaseReads = resolve;
      });
      repository.findProposalById = async (id: string) => {
        const found = await originalFind(id);
        reads += 1;
        if (reads === 2) {
          releaseReads();
        }
        await bothRead;
        return found ? { ...found } : null;
      };

      const approverTwo: ModerationActor = { id: 'moderator-2', permissions: ['APROBADOR'] };
      const results = await Promise.allSettled([
        service.rejectProposal('prop-race-2', 'Primer rechazo concurrente fundado.', approver, '10.0.0.1'),
        service.rejectProposal('prop-race-2', 'Segundo rechazo concurrente fundado.', approverTwo, '10.0.0.2'),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(ConflictException);
      expect(repository.proposals[0].status).toBe('RECHAZADO');
      expect(repository.audits).toHaveLength(1);
      expect(repository.audits[0].actorId).toBe('moderator-1');
    });

    it('prevents cancelling event or overwriting report if another concurrent resolution already closed the report (409)', async () => {
      repository.reports = [
        {
          id: 'rep-race',
          eventId: 'evt-900',
          reporterUserId: 'u-rep',
          reason: 'SPAM',
          description: 'Reporte concurrente',
          status: 'RECIBIDO',
          reviewedBy: null,
          reviewedAt: null,
          resolutionNotes: null,
          createdAt: new Date().toISOString(),
        },
      ];

      const originalFindReport = repository.findReportById.bind(repository);
      let reads = 0;
      let releaseReads!: () => void;
      const bothRead = new Promise<void>((resolve) => {
        releaseReads = resolve;
      });
      repository.findReportById = async (id: string) => {
        const found = await originalFindReport(id);
        reads += 1;
        if (reads === 2) {
          releaseReads();
        }
        await bothRead;
        return found ? { ...found } : null;
      };

      const approverTwo: ModerationActor = { id: 'moderator-2', permissions: ['APROBADOR'] };
      const results = await Promise.allSettled([
        service.resolveReport(
          'rep-race',
          { action: 'DESESTIMAR', resolutionNotes: 'Desestimado en carrera concurrente.' },
          approver,
          '127.0.0.1',
        ),
        service.resolveReport(
          'rep-race',
          { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: 'Intento concurrente de baja tras cierre.' },
          approverTwo,
          '127.0.0.2',
        ),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(ConflictException);
      expect(repository.reports[0].status).toBe('DESESTIMADO');
      expect(repository.cancelledEvents).toHaveLength(0);
      expect(repository.audits).toHaveLength(1);
      expect(repository.audits[0].action).toBe('REPORT_DISMISSED');
    });
  });

  describe('PR-2.2 Moderation Invariants (Unit)', () => {
    it('T2.2.2: blocks with 400 already-started proposals or startTime === now and detects stale schedule race', async () => {
      const fixedNow = new Date('2026-12-10T15:00:00.000Z');
      const timedService = new ModerationServiceImpl(repository, eventRepository, () => fixedNow);

      repository.proposals = [
        {
          id: 'prop-past',
          title: 'Pasado',
          description: 'Ya empezó',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Juan',
          buildingId: 'BLQ-A',
          specificLocation: 'A-101',
          startTime: new Date(fixedNow.getTime() - 1).toISOString(),
          endTime: new Date(fixedNow.getTime() + 3_600_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'ALTA',
        },
        {
          id: 'prop-exact-now',
          title: 'Justo Ahora',
          description: 'Inicia exactamente en now()',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Juan',
          buildingId: 'BLQ-A',
          specificLocation: 'A-102',
          startTime: fixedNow.toISOString(),
          endTime: new Date(fixedNow.getTime() + 3_600_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'ALTA',
        },
        {
          id: 'prop-future-ok',
          title: 'Futuro Válido',
          description: 'Inicia después de now()',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Juan',
          buildingId: 'BLQ-A',
          specificLocation: 'A-103',
          startTime: new Date(fixedNow.getTime() + 1_000).toISOString(),
          endTime: new Date(fixedNow.getTime() + 3_601_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'ALTA',
        },
        {
          id: 'prop-stale-past',
          title: 'Carrera a Pasado',
          description: 'Mutado a startTime pasado entre lectura y aprobación',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Juan',
          buildingId: 'BLQ-A',
          specificLocation: 'A-104',
          startTime: new Date(fixedNow.getTime() + 7_200_000).toISOString(),
          endTime: new Date(fixedNow.getTime() + 10_800_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'ALTA',
        },
        {
          id: 'prop-stale-rescheduled',
          title: 'Carrera a Otro Futuro',
          description: 'Mutado a otro startTime futuro entre lectura y aprobación',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'Juan',
          buildingId: 'BLQ-A',
          specificLocation: 'A-105',
          startTime: new Date(fixedNow.getTime() + 7_200_000).toISOString(),
          endTime: new Date(fixedNow.getTime() + 10_800_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'ALTA',
        },
      ];

      await expect(timedService.approveProposal('prop-past', approver, '127.0.0.1')).rejects.toThrow(
        BadRequestException,
      );
      await expect(timedService.approveProposal('prop-exact-now', approver, '127.0.0.1')).rejects.toThrow(
        BadRequestException,
      );
      await timedService.approveProposal('prop-future-ok', approver, '127.0.0.1');
      expect(repository.proposals.find((p) => p.id === 'prop-future-ok')?.status).toBe('PUBLICADO');

      const origApprove = repository.approveProposal.bind(repository);
      repository.approveProposal = async (eventId, options, audit) => {
        if (eventId === 'prop-stale-past') {
          const target = repository.proposals.find((p) => p.id === 'prop-stale-past')!;
          target.startTime = new Date(fixedNow.getTime() - 60_000).toISOString();
        }
        if (eventId === 'prop-stale-rescheduled') {
          const target = repository.proposals.find((p) => p.id === 'prop-stale-rescheduled')!;
          target.startTime = new Date(fixedNow.getTime() + 86_400_000).toISOString();
        }
        return origApprove(eventId, options, audit);
      };

      await expect(timedService.approveProposal('prop-stale-past', approver, '127.0.0.1')).rejects.toThrow(
        BadRequestException,
      );
      expect(repository.proposals.find((p) => p.id === 'prop-stale-past')?.status).toBe('PENDIENTE_APROBACION');

      await expect(timedService.approveProposal('prop-stale-rescheduled', approver, '127.0.0.1')).rejects.toThrow(
        ConflictException,
      );
      expect(repository.proposals.find((p) => p.id === 'prop-stale-rescheduled')?.status).toBe(
        'PENDIENTE_APROBACION',
      );
    });

    it('T2.2.3: getPendingProposalsPage paginates after filtering urgency with consistent total', async () => {
      const fixedNow = new Date('2026-12-10T10:00:00.000Z');
      const boundary = fixedNow.getTime() + 48 * 3_600_000;
      const timedService = new ModerationServiceImpl(repository, eventRepository, () => fixedNow);

      repository.proposals = [
        {
          id: 'a-1',
          title: 'Urgente 1',
          description: 'D1',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'O1',
          buildingId: 'BLQ-A',
          specificLocation: 'A-1',
          startTime: new Date(fixedNow.getTime() + 3_600_000).toISOString(),
          endTime: new Date(fixedNow.getTime() + 7_200_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'NORMAL', // Deliberately stale cached value; query recalculates dynamically
        },
        {
          id: 'a-2',
          title: 'Urgente Borde 48h',
          description: 'D2',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'O1',
          buildingId: 'BLQ-A',
          specificLocation: 'A-2',
          startTime: new Date(boundary).toISOString(),
          endTime: new Date(boundary + 3_600_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'NORMAL',
        },
        {
          id: 'n-1',
          title: 'Normal Borde 48h+1ms',
          description: 'D3',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'O1',
          buildingId: 'BLQ-A',
          specificLocation: 'A-3',
          startTime: new Date(boundary + 1).toISOString(),
          endTime: new Date(boundary + 3_600_001).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'ALTA',
        },
      ];

      const altaPage2 = await timedService.getPendingProposalsPage({ page: 2, limit: 1, urgency: 'ALTA' }, approver);
      expect(altaPage2.total).toBe(2);
      expect(altaPage2.items).toHaveLength(1);
      expect(altaPage2.items[0].id).toBe('a-2');
      expect(altaPage2.items[0].urgency).toBe('ALTA');

      const normalPage1 = await timedService.getPendingProposalsPage({ page: 1, limit: 5, urgency: 'NORMAL' }, approver);
      expect(normalPage1.total).toBe(1);
      expect(normalPage1.items.map((i) => i.id)).toEqual(['n-1']);
      expect(normalPage1.items[0].urgency).toBe('NORMAL');
    });

    it('T2.2.4: resolveReport enforces 10..500 trimmed chars note in service for DAR_DE_BAJA_EVENTO without bypassing DTO', async () => {
      repository.reports = [
        {
          id: 'rep-ci10',
          eventId: 'evt-ci10',
          reporterUserId: 'secret-reporter',
          reason: 'SPAM',
          description: 'Detalle',
          status: 'RECIBIDO',
          reviewedBy: null,
          reviewedAt: null,
          resolutionNotes: null,
          createdAt: new Date().toISOString(),
        },
      ];
      repository.eventStatuses.set('evt-ci10', 'PUBLICADO');

      for (const badNotes of ['', '         ', '   123456789   ', '123456789', 'x'.repeat(501)]) {
        await expect(
          service.resolveReport(
            'rep-ci10',
            { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: badNotes },
            approver,
            '127.0.0.1',
          ),
        ).rejects.toThrow(BadRequestException);
      }
      expect(repository.cancelledEvents).toHaveLength(0);

      // Exact 500 characters with surrounding spaces must be trimmed and accepted
      await service.resolveReport(
        'rep-ci10',
        { action: 'DAR_DE_BAJA_EVENTO', resolutionNotes: `  ${'a'.repeat(500)}  ` },
        approver,
        '127.0.0.1',
      );
      expect(repository.reports[0].resolutionNotes).toBe('a'.repeat(500));

      // DESESTIMAR keeps range up to 1000 characters
      repository.reports.push({
        id: 'rep-desestimar-600',
        eventId: 'evt-ci10',
        reporterUserId: 'secret-reporter',
        reason: 'OTRO',
        description: 'Detalle',
        status: 'RECIBIDO',
        reviewedBy: null,
        reviewedAt: null,
        resolutionNotes: null,
        createdAt: new Date().toISOString(),
      });
      await service.resolveReport(
        'rep-desestimar-600',
        { action: 'DESESTIMAR', resolutionNotes: 'b'.repeat(600) },
        approver,
        '127.0.0.1',
      );
      expect(repository.reports[1].status).toBe('DESESTIMADO');
    });

    it('T2.2.5: getReports and getReportById never expose reporterUserId even if present in storage', async () => {
      repository.reports = [
        {
          id: 'rep-priv',
          eventId: 'evt-priv',
          reporterUserId: 'private-reporter-user-id',
          reason: 'ACOSO',
          description: 'Descripción del reporte',
          status: 'RECIBIDO',
          reviewedBy: null,
          reviewedAt: null,
          resolutionNotes: null,
          createdAt: new Date().toISOString(),
        },
      ];

      const list = await service.getReports({}, approver);
      const detail = await service.getReportById('rep-priv', approver);
      expect(list).toHaveLength(1);
      expect('reporterUserId' in list[0]).toBe(false);
      expect('reporterUserId' in detail).toBe(false);
    });

    it('unifies temporal reference between listing and detail using injected clock', async () => {
      const distantClock = new Date('2029-05-01T10:00:00.000Z');
      const boundaryMs = distantClock.getTime() + 48 * 3_600_000;
      const timedService = new ModerationServiceImpl(repository, eventRepository, () => distantClock);

      repository.proposals = [
        {
          id: 'clock-alta',
          title: 'Justo en 48h futuro lejano',
          description: 'D',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'O1',
          buildingId: 'BLQ-A',
          specificLocation: 'A-1',
          startTime: new Date(boundaryMs).toISOString(),
          endTime: new Date(boundaryMs + 3_600_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: distantClock.toISOString(),
          urgency: 'NORMAL',
        },
        {
          id: 'clock-normal',
          title: 'En 48h+1ms futuro lejano',
          description: 'D',
          category: 'ACADEMICO',
          organizerId: 'u1',
          organizerName: 'O1',
          buildingId: 'BLQ-A',
          specificLocation: 'A-2',
          startTime: new Date(boundaryMs + 1).toISOString(),
          endTime: new Date(boundaryMs + 3_600_001).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: distantClock.toISOString(),
          urgency: 'ALTA',
        },
      ];

      const listAll = await timedService.getPendingProposals({ page: 1, limit: 10 }, approver);
      const pageAll = await timedService.getPendingProposalsPage({ page: 1, limit: 10 }, approver);
      const detailAlta = await timedService.getProposalById('clock-alta', approver);
      const detailNormal = await timedService.getProposalById('clock-normal', approver);

      expect(listAll.map((p) => p.urgency)).toEqual(['ALTA', 'NORMAL']);
      expect(pageAll.items.map((p) => p.urgency)).toEqual(['ALTA', 'NORMAL']);
      expect(detailAlta.urgency).toBe('ALTA');
      expect(detailNormal.urgency).toBe('NORMAL');
    });

    it('rejects with 403 in repository if organizerId changes to match approver after initial service read', async () => {
      const fixedNow = new Date('2026-12-10T10:00:00.000Z');
      const timedService = new ModerationServiceImpl(repository, eventRepository, () => fixedNow);
      repository.proposals = [
        {
          id: 'prop-owner-race',
          title: 'Carrera Propiedad',
          description: 'El organizador cambia antes de bloquear fila',
          category: 'ACADEMICO',
          organizerId: 'other-owner',
          organizerName: 'O1',
          buildingId: 'BLQ-A',
          specificLocation: 'A-1',
          startTime: new Date(fixedNow.getTime() + 7_200_000).toISOString(),
          endTime: new Date(fixedNow.getTime() + 10_800_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'ALTA',
        },
      ];

      const origApprove = repository.approveProposal.bind(repository);
      repository.approveProposal = async (eventId, options, audit) => {
        if (eventId === 'prop-owner-race') {
          repository.proposals[0].organizerId = approver.id;
        }
        return origApprove(eventId, options, audit);
      };

      await expect(timedService.approveProposal('prop-owner-race', approver, '127.0.0.1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(repository.proposals[0].status).toBe('PENDIENTE_APROBACION');
      expect(repository.audits).toHaveLength(0);
    });

    it('PR-3.3: emits EVENT_RESCHEDULED only when pendingRescheduleNotice=true, retries SPACE_CHANGED in UoW, and rolls back if outbox fails', async () => {
      const drafts: TransactionalNotificationDraft[] = [];
      const uow = createPrismaUnitOfWork({
        $transaction: async (fn) => {
          const snapProposals = repository.proposals.map((p) => ({ ...p }));
          const snapAudits = [...repository.audits];
          try {
            return await fn({});
          } catch (error) {
            repository.proposals = snapProposals;
            repository.audits = snapAudits;
            throw error;
          }
        },
      });
      const outboxWriter: ITransactionalOutboxWriter = {
        enqueue: vi.fn(async (_tx, draft) => {
          drafts.push(draft);
        }),
        enqueueBatch: vi.fn(async (_tx, batch) => {
          drafts.push(...batch);
        }),
        cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
      };

      const fixedNow = new Date('2026-12-10T10:00:00.000Z');
      repository.proposals = [
        {
          id: 'prop-normal',
          title: 'Sin Reprogramación',
          description: 'Aprobación normal aunque tenga inscritos',
          category: 'ACADEMICO',
          organizerId: 'org-1',
          organizerName: 'O1',
          buildingId: 'BLQ-A',
          specificLocation: 'A-101',
          startTime: new Date(fixedNow.getTime() + 7_200_000).toISOString(),
          endTime: new Date(fixedNow.getTime() + 10_800_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'NORMAL',
        },
        {
          id: 'prop-d03',
          title: 'Con Reprogramación D-03',
          description: 'Cambio de lugar tras publicación',
          category: 'ACADEMICO',
          organizerId: 'org-1',
          organizerName: 'O1',
          buildingId: 'BLQ-A',
          specificLocation: 'A-202',
          startTime: new Date(fixedNow.getTime() + 7_200_000).toISOString(),
          endTime: new Date(fixedNow.getTime() + 10_800_000).toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: fixedNow.toISOString(),
          urgency: 'ALTA',
        },
      ];

      const origApprove = repository.approveProposal.bind(repository);
      let d03Calls = 0;
      repository.approveProposal = async (eventId, options, audit) => {
        if (eventId === 'prop-d03') {
          d03Calls += 1;
        }
        const ok = await origApprove(eventId, options, audit);
        if (ok && options.onTransitioned) {
          options.onTransitioned({
            eventId,
            title: eventId === 'prop-d03' ? 'Con Reprogramación D-03' : 'Sin Reprogramación',
            organizerId: 'org-1',
            organizerEmail: 'org@escuelaing.edu.co',
            stateVersion: d03Calls + 1,
            wasPendingRescheduleNotice: eventId === 'prop-d03',
            startTime: new Date(fixedNow.getTime() + 7_200_000),
            endTime: new Date(fixedNow.getTime() + 10_800_000),
            buildingId: 'BLQ-A',
            specificLocation: 'A-202',
            modality: 'PRESENCIAL',
            confirmedAttendees: [{ id: 'att-1', email: 'att1@mail.escuelaing.edu.co' }],
          });
        }
        return ok;
      };

      const atomicService = new ModerationServiceImpl(
        repository,
        eventRepository,
        () => fixedNow,
        uow,
        outboxWriter,
      );

      await atomicService.approveProposal('prop-normal', approver, '127.0.0.1');
      expect(drafts.map((d) => d.eventType)).toEqual(['EVENT_APPROVED']);

      drafts.length = 0;
      await atomicService.approveProposal('prop-d03', approver, '127.0.0.1');
      expect(drafts.map((d) => d.eventType)).toEqual(['EVENT_APPROVED', 'EVENT_RESCHEDULED']);
      expect(drafts[1]!.recipientId).toBe('att-1');

      repository.proposals.push({
        id: 'prop-fail-outbox',
        title: 'Rollback outbox',
        description: 'Debe revertir propuesta',
        category: 'ACADEMICO',
        organizerId: 'org-1',
        organizerName: 'O1',
        buildingId: 'BLQ-B',
        specificLocation: 'B-1',
        startTime: new Date(fixedNow.getTime() + 7_200_000).toISOString(),
        endTime: new Date(fixedNow.getTime() + 10_800_000).toISOString(),
        status: 'PENDIENTE_APROBACION',
        createdAt: fixedNow.toISOString(),
        urgency: 'NORMAL',
      });
      const failingWriter: ITransactionalOutboxWriter = {
        enqueue: vi.fn().mockRejectedValue(new Error('outbox mod fail')),
        enqueueBatch: vi.fn().mockRejectedValue(new Error('outbox mod fail')),
        cancelPendingEventReminders: vi.fn().mockResolvedValue(0),
      };
      const failingService = new ModerationServiceImpl(
        repository,
        eventRepository,
        () => fixedNow,
        uow,
        failingWriter,
      );

      await expect(failingService.rejectProposal('prop-fail-outbox', 'Motivo válido suficiente.', approver)).rejects.toThrow(
        'outbox mod fail',
      );
      expect(repository.proposals.find((p) => p.id === 'prop-fail-outbox')?.status).toBe('PENDIENTE_APROBACION');
    });
  });
});

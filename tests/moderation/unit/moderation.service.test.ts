import { describe, expect, it, beforeEach } from 'vitest';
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
    service = new ModerationServiceImpl(repository, eventRepository);
  });

  describe('getSummary', () => {
    it('calcula correctamente contadores de propuestas y reportes pendientes', async () => {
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
          startTime: new Date().toISOString(),
          endTime: new Date().toISOString(),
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
          startTime: new Date('2026-11-20T10:00:00Z').toISOString(),
          endTime: new Date('2026-11-20T12:00:00Z').toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: new Date().toISOString(),
          urgency: 'NORMAL',
        },
      ];
    });

    it('aprueba la propuesta y registra auditoría inmutable (RN-019)', async () => {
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

    it('rechaza 403 si quien aprueba es el propietario (anti-autoaprobación) o carece de APROBADOR', async () => {
      await expect(service.approveProposal('prop-1', ownerApprover, '127.0.0.1')).rejects.toThrow(ForbiddenException);
      await expect(service.approveProposal('prop-1', pureAdmin, '127.0.0.1')).rejects.toThrow(ForbiddenException);
      await expect(service.approveProposal('prop-1', publisherOnly, '127.0.0.1')).rejects.toThrow(ForbiddenException);

      const proposal = await repository.findProposalById('prop-1');
      expect(proposal?.status).toBe('PENDIENTE_APROBACION');
      expect(repository.audits).toHaveLength(0);
    });

    it('oculta propuestas en BORRADOR (404) y rechaza 409 si la propuesta no está pendiente', async () => {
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

    it('RF-APR-03: rechaza aprobación con BusinessRuleException si detecta conflicto espacial preventivo', async () => {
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
          startTime: new Date('2026-11-20T18:00:00Z').toISOString(),
          endTime: new Date('2026-11-20T22:00:00Z').toISOString(),
          status: 'PENDIENTE_APROBACION',
          createdAt: new Date().toISOString(),
          urgency: 'NORMAL',
        },
      ];
    });

    it('exige motivo justificado >= 10 caracteres (RF-APR-02)', async () => {
      await expect(service.rejectProposal('prop-1', 'No va', approver, '127.0.0.1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rechaza 403 si quien rechaza es el propietario o carece de APROBADOR', async () => {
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

    it('rechaza formalmente y genera registro de auditoría (RN-019)', async () => {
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

    it('RF-REP-02: DAR_DE_BAJA_EVENTO cancela el evento reportado y registra auditoría', async () => {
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

    it('RF-REP-02: DESESTIMAR desestima el reporte sin cancelar el evento', async () => {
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

    it('rechaza 403 si quien resuelve denuncia no tiene capacidad APROBADOR', async () => {
      await expect(
        service.resolveReport(
          'rep-1',
          { action: 'DESESTIMAR', resolutionNotes: 'Administrador puro no puede moderar denuncias.' },
          pureAdmin,
          '127.0.0.1',
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rechaza DAR_DE_BAJA_EVENTO con 409 si el evento ya está CANCELADO o ARCHIVADO y 404 si no existe, manteniendo el reporte abierto para DESESTIMAR', async () => {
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

      // En cambio DESESTIMAR sí puede cerrar el reporte sin alterar el evento terminal.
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

  describe('transiciones atómicas ante concurrencia', () => {
    it('garantiza que dos solicitudes concurrentes (aprobar vs rechazar) no sobrescriban el dictamen y respondan 409 a la segunda', async () => {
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
          startTime: new Date('2026-11-20T10:00:00Z').toISOString(),
          endTime: new Date('2026-11-20T12:00:00Z').toISOString(),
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

    it('impide 409 sobrescritura y doble auditoría entre dos aprobaciones simultáneas', async () => {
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
          startTime: new Date('2026-11-22T10:00:00Z').toISOString(),
          endTime: new Date('2026-11-22T12:00:00Z').toISOString(),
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

    it('impide 409 sobrescritura entre dos rechazos o aprobaciones concurrentes sobre la misma propuesta', async () => {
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
          startTime: new Date('2026-11-21T10:00:00Z').toISOString(),
          endTime: new Date('2026-11-21T12:00:00Z').toISOString(),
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

    it('evita cancelar evento ni sobrescribir denuncia si otra resolución concurrente ya cerró el reporte (409)', async () => {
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
});

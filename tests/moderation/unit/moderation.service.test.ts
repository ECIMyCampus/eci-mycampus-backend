import { describe, expect, it, beforeEach } from 'vitest';
import { ModerationServiceImpl } from '../../../src/modules/moderation/services/impl/moderation.service.impl';
import { InMemoryModerationRepository } from '../support/fixtures';
import { BadRequestException, BusinessRuleException, ResourceNotFoundException } from '../../../src/shared/errors/app.exception';
import type { IEventRepository } from '../../../src/modules/events';
import { buildEvent } from '../../events/support/fixtures';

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

      const summary = await service.getSummary();
      expect(summary.pendingProposalsCount).toBe(1);
      expect(summary.openReportsCount).toBe(1);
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
      await service.approveProposal('prop-1', 'moderator-1', '127.0.0.1');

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

    it('RF-APR-03: rechaza aprobación con BusinessRuleException si detecta conflicto espacial preventivo', async () => {
      eventRepository.findOverlappingEvents = async () => [
        buildEvent({
          id: 'evt-existing',
          title: 'Clase Magistral',
          buildingId: 'BLQ-B',
          specificLocation: 'B-101',
        }),
      ];

      await expect(service.approveProposal('prop-1', 'moderator-1', '127.0.0.1')).rejects.toThrow(
        BusinessRuleException,
      );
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
      await expect(
        service.rejectProposal('prop-1', 'No va', 'moderator-1', '127.0.0.1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rechaza formalmente y genera registro de auditoría (RN-019)', async () => {
      await service.rejectProposal(
        'prop-1',
        'El evento incumple el manual de convivencia y políticas de campus.',
        'moderator-1',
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
        'moderator-1',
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
        'moderator-1',
        '127.0.0.1',
      );

      const report = await repository.findReportById('rep-1');
      expect(report?.status).toBe('DESESTIMADO');
      expect(repository.cancelledEvents).toHaveLength(0);
      expect(repository.audits[0].action).toBe('REPORT_DISMISSED');
    });
  });
});

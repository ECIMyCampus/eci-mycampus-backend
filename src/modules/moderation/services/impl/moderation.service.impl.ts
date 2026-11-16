import {
  BadRequestException,
  BusinessRuleException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import type { IEventRepository } from '../../../events';
import type {
  PendingProposalsQueryDTO,
  ReportsQueryDTO,
  ResolveReportRequestDTO,
} from '../../models/dto/request/moderation.request.dto';
import type {
  ModerationProposalResponseDTO,
  ModerationReportResponseDTO,
  ModerationSummaryResponseDTO,
} from '../../models/dto/response/moderation.response.dto';
import type { IModerationRepository } from '../../repositories/moderation.repository';
import type { IModerationService } from '../moderation.service';

export class ModerationServiceImpl implements IModerationService {
  constructor(
    private readonly moderationRepository: IModerationRepository,
    private readonly eventRepository?: IEventRepository,
  ) {}

  async getSummary(): Promise<ModerationSummaryResponseDTO> {
    return this.moderationRepository.countSummary();
  }

  async getPendingProposals(query: PendingProposalsQueryDTO): Promise<ModerationProposalResponseDTO[]> {
    return this.moderationRepository.findPendingProposals(query);
  }

  async getProposalById(id: string): Promise<ModerationProposalResponseDTO> {
    const proposal = await this.moderationRepository.findProposalById(id);
    if (!proposal) {
      throw new ResourceNotFoundException(`Propuesta de evento con ID '${id}' no encontrada.`);
    }
    return proposal;
  }

  async approveProposal(eventId: string, moderatorId: string, ipAddress: string): Promise<void> {
    const proposal = await this.getProposalById(eventId);

    // RF-APR-03: Verificación preventiva de colisiones de espacio durante el dictamen
    if (this.eventRepository) {
      const overlapping = await this.eventRepository.findOverlappingEvents(
        proposal.buildingId,
        proposal.specificLocation,
        new Date(proposal.startTime),
        new Date(proposal.endTime),
        eventId,
      );

      if (overlapping.length > 0) {
        throw new BusinessRuleException(
          `Conflicto espacial preventivo (RF-APR-03): el espacio '${proposal.specificLocation}' ya fue asignado a otro evento en esa misma franja horaria.`,
        );
      }
    }

    await this.moderationRepository.approveProposal(eventId);

    // RN-019: Registro inmutable en auditoría
    await this.moderationRepository.logAudit({
      actorId: moderatorId,
      action: 'PROPOSAL_APPROVED',
      targetEntity: 'Event',
      targetId: eventId,
      payload: { title: proposal.title, buildingId: proposal.buildingId, location: proposal.specificLocation },
      ipAddress,
    });
  }

  async rejectProposal(eventId: string, reason: string, moderatorId: string, ipAddress: string): Promise<void> {
    if (!reason || reason.trim().length < 10) {
      throw new BadRequestException('El motivo de rechazo institucional debe tener al menos 10 caracteres fundamentados.');
    }

    const proposal = await this.getProposalById(eventId);
    await this.moderationRepository.rejectProposal(eventId, reason.trim());

    // RN-019: Registro inmutable en auditoría
    await this.moderationRepository.logAudit({
      actorId: moderatorId,
      action: 'PROPOSAL_REJECTED',
      targetEntity: 'Event',
      targetId: eventId,
      payload: { title: proposal.title, reason: reason.trim() },
      ipAddress,
    });
  }

  async getReports(query: ReportsQueryDTO): Promise<ModerationReportResponseDTO[]> {
    return this.moderationRepository.findReports(query);
  }

  async getReportById(id: string): Promise<ModerationReportResponseDTO> {
    const report = await this.moderationRepository.findReportById(id);
    if (!report) {
      throw new ResourceNotFoundException(`Denuncia o reporte con ID '${id}' no encontrado.`);
    }
    return report;
  }

  async resolveReport(
    reportId: string,
    dto: ResolveReportRequestDTO,
    moderatorId: string,
    ipAddress: string,
  ): Promise<void> {
    const report = await this.getReportById(reportId);

    if (dto.action === 'DAR_DE_BAJA_EVENTO') {
      // Retiro o baja definitiva del evento reportado
      await this.moderationRepository.cancelEvent(report.eventId, dto.resolutionNotes);
      await this.moderationRepository.resolveReport(reportId, 'RESUELTO', moderatorId, dto.resolutionNotes);

      // RN-019: Auditoría
      await this.moderationRepository.logAudit({
        actorId: moderatorId,
        action: 'EVENT_TAKEN_DOWN_BY_MODERATION',
        targetEntity: 'Event',
        targetId: report.eventId,
        payload: { reportId, reason: report.reason, notes: dto.resolutionNotes },
        ipAddress,
      });
    } else {
      // Desestimación fundamentada de la denuncia
      await this.moderationRepository.resolveReport(reportId, 'DESESTIMADO', moderatorId, dto.resolutionNotes);

      // RN-019: Auditoría
      await this.moderationRepository.logAudit({
        actorId: moderatorId,
        action: 'REPORT_DISMISSED',
        targetEntity: 'EventReport',
        targetId: reportId,
        payload: { eventId: report.eventId, notes: dto.resolutionNotes },
        ipAddress,
      });
    }
  }
}

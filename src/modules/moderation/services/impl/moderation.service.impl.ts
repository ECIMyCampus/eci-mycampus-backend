import {
  BadRequestException,
  BusinessRuleException,
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import { hasCapability } from '../../../../shared/security/identity';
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
import type { IModerationService, ModerationActor } from '../moderation.service';

function normalizeIpAddress(ipAddress?: string): string {
  const trimmed = ipAddress?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'internal';
}

export class ModerationServiceImpl implements IModerationService {
  constructor(
    private readonly moderationRepository: IModerationRepository,
    private readonly eventRepository?: IEventRepository,
  ) {}

  private assertApprover(actor: ModerationActor): void {
    if (!hasCapability(actor, 'APROBADOR')) {
      throw new ForbiddenException(
        'Solo los usuarios con capacidad APROBADOR pueden moderar eventos o reportes.',
        'ACCESS_DENIED',
      );
    }
  }

  private assertNotSelfModeration(proposal: ModerationProposalResponseDTO, actor: ModerationActor): void {
    if (proposal.organizerId === actor.id) {
      throw new ForbiddenException(
        'El propietario del evento no puede aprobar ni rechazar su propia propuesta.',
        'ACCESS_DENIED',
      );
    }
  }

  async getSummary(actor?: ModerationActor): Promise<ModerationSummaryResponseDTO> {
    if (actor) {
      this.assertApprover(actor);
    }
    return this.moderationRepository.countSummary();
  }

  async getPendingProposals(
    query: PendingProposalsQueryDTO,
    actor?: ModerationActor,
  ): Promise<ModerationProposalResponseDTO[]> {
    if (actor) {
      this.assertApprover(actor);
    }
    return this.moderationRepository.findPendingProposals(query);
  }

  async getProposalById(id: string, actor?: ModerationActor): Promise<ModerationProposalResponseDTO> {
    if (actor) {
      this.assertApprover(actor);
    }
    const proposal = await this.moderationRepository.findProposalById(id);
    if (!proposal || proposal.status === 'BORRADOR') {
      throw new ResourceNotFoundException(`Propuesta de evento con ID '${id}' no encontrada.`);
    }
    return proposal;
  }

  async approveProposal(eventId: string, actor: ModerationActor, ipAddress?: string): Promise<void> {
    this.assertApprover(actor);
    const proposal = await this.getProposalById(eventId, actor);
    this.assertNotSelfModeration(proposal, actor);

    if (proposal.status !== 'PENDIENTE_APROBACION') {
      throw new ConflictException(
        `La propuesta '${eventId}' no puede aprobarse en su estado actual (${proposal.status}).`,
      );
    }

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

    const transitioned = await this.moderationRepository.approveProposal(eventId, {
      actorId: actor.id,
      action: 'PROPOSAL_APPROVED',
      targetEntity: 'Event',
      targetId: eventId,
      payload: { title: proposal.title, buildingId: proposal.buildingId, location: proposal.specificLocation },
      ipAddress: normalizeIpAddress(ipAddress),
    });

    if (!transitioned) {
      throw new ConflictException(
        `La propuesta '${eventId}' ya fue procesada concurrentemente por otro moderador.`,
      );
    }
  }

  async rejectProposal(eventId: string, reason: string, actor: ModerationActor, ipAddress?: string): Promise<void> {
    this.assertApprover(actor);
    if (!reason || reason.trim().length < 10) {
      throw new BadRequestException('El motivo de rechazo institucional debe tener al menos 10 caracteres fundamentados.');
    }

    const proposal = await this.getProposalById(eventId, actor);
    this.assertNotSelfModeration(proposal, actor);

    if (proposal.status !== 'PENDIENTE_APROBACION') {
      throw new ConflictException(
        `La propuesta '${eventId}' no puede rechazarse en su estado actual (${proposal.status}).`,
      );
    }

    const trimmedReason = reason.trim();
    const transitioned = await this.moderationRepository.rejectProposal(eventId, trimmedReason, {
      actorId: actor.id,
      action: 'PROPOSAL_REJECTED',
      targetEntity: 'Event',
      targetId: eventId,
      payload: { title: proposal.title, reason: trimmedReason },
      ipAddress: normalizeIpAddress(ipAddress),
    });

    if (!transitioned) {
      throw new ConflictException(
        `La propuesta '${eventId}' ya fue procesada concurrentemente por otro moderador.`,
      );
    }
  }

  async getReports(query: ReportsQueryDTO, actor?: ModerationActor): Promise<ModerationReportResponseDTO[]> {
    if (actor) {
      this.assertApprover(actor);
    }
    return this.moderationRepository.findReports(query);
  }

  async getReportById(id: string, actor?: ModerationActor): Promise<ModerationReportResponseDTO> {
    if (actor) {
      this.assertApprover(actor);
    }
    const report = await this.moderationRepository.findReportById(id);
    if (!report) {
      throw new ResourceNotFoundException(`Denuncia o reporte con ID '${id}' no encontrado.`);
    }
    return report;
  }

  async resolveReport(
    reportId: string,
    dto: ResolveReportRequestDTO,
    actor: ModerationActor,
    ipAddress?: string,
  ): Promise<void> {
    this.assertApprover(actor);
    const report = await this.getReportById(reportId, actor);

    if (report.status === 'RESUELTO' || report.status === 'DESESTIMADO') {
      throw new ConflictException(`La denuncia '${reportId}' ya fue cerrada con estado '${report.status}'.`);
    }

    const clientIp = normalizeIpAddress(ipAddress);
    const isTakedown = dto.action === 'DAR_DE_BAJA_EVENTO';
    const nextStatus = isTakedown ? 'RESUELTO' : 'DESESTIMADO';

    const outcome = await this.moderationRepository.resolveReport(
      reportId,
      nextStatus,
      actor.id,
      dto.resolutionNotes,
      {
        ...(isTakedown ? { cancelEventId: report.eventId } : {}),
        audit: isTakedown
          ? {
              actorId: actor.id,
              action: 'EVENT_TAKEN_DOWN_BY_MODERATION',
              targetEntity: 'Event',
              targetId: report.eventId,
              payload: { reportId, reason: report.reason, notes: dto.resolutionNotes },
              ipAddress: clientIp,
            }
          : {
              actorId: actor.id,
              action: 'REPORT_DISMISSED',
              targetEntity: 'EventReport',
              targetId: reportId,
              payload: { eventId: report.eventId, notes: dto.resolutionNotes },
              ipAddress: clientIp,
            },
      },
    );

    if (outcome === 'REPORT_CONFLICT') {
      throw new ConflictException(
        `La denuncia '${reportId}' ya fue cerrada concurrentemente por otro moderador.`,
      );
    }
    if (outcome === 'EVENT_NOT_FOUND') {
      throw new ResourceNotFoundException(`El evento '${report.eventId}' asociado a la denuncia no existe.`);
    }
    if (outcome === 'EVENT_TERMINAL') {
      throw new ConflictException(
        `El evento '${report.eventId}' ya está CANCELADO o ARCHIVADO y no admite baja; utiliza DESESTIMAR para cerrar la denuncia.`,
      );
    }
  }
}

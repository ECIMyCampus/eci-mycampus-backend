import {
  buildEventApprovedDraft,
  buildEventCancelledDrafts,
  buildEventRejectedDraft,
  buildEventRescheduledDrafts,
} from '../../../../shared/application/event-notification-payloads';
import type { ITransactionalOutboxWriter } from '../../../../shared/application/outbox';
import type { IUnitOfWork } from '../../../../shared/application/unit-of-work';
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
  SetEventFeaturedResponseDTO,
} from '../../models/dto/response/moderation.response.dto';
import type {
  IModerationRepository,
  ModerationCancelledEventSnapshot,
  ModerationProposalTransitionSnapshot,
} from '../../repositories/moderation.repository';
import type { IModerationService, ModerationActor, ModerationProposalsPage } from '../moderation.service';

function normalizeIpAddress(ipAddress?: string): string {
  const trimmed = ipAddress?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'internal';
}

export class ModerationServiceImpl implements IModerationService {
  constructor(
    private readonly moderationRepository: IModerationRepository,
    private readonly eventRepository?: IEventRepository,
    private readonly clock: () => Date = () => new Date(),
    private readonly unitOfWork?: IUnitOfWork,
    private readonly outboxWriter?: ITransactionalOutboxWriter,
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
    return this.moderationRepository.findPendingProposals(query, this.clock());
  }

  async getPendingProposalsPage(
    query: PendingProposalsQueryDTO,
    actor?: ModerationActor,
  ): Promise<ModerationProposalsPage> {
    if (actor) {
      this.assertApprover(actor);
    }
    const now = this.clock();
    const [items, total] = await Promise.all([
      this.moderationRepository.findPendingProposals(query, now),
      this.moderationRepository.countPendingProposals(query, now),
    ]);
    return { items, total };
  }

  async getProposalById(id: string, actor?: ModerationActor): Promise<ModerationProposalResponseDTO> {
    if (actor) {
      this.assertApprover(actor);
    }
    const proposal = await this.moderationRepository.findProposalById(id, this.clock());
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

    const now = this.clock();
    const proposalStartTime = new Date(proposal.startTime);
    const proposalEndTime = new Date(proposal.endTime);
    if (proposalStartTime.getTime() <= now.getTime()) {
      throw new BadRequestException(
        'No es posible aprobar una propuesta cuya fecha de inicio ya ocurrió o está en curso.',
      );
    }

    // RF-APR-03: Preventive venue/time collision check during approval
    if (this.eventRepository) {
      const overlapping = await this.eventRepository.findOverlappingEvents(
        proposal.buildingId,
        proposal.specificLocation,
        proposalStartTime,
        proposalEndTime,
        eventId,
      );

      if (overlapping.length > 0) {
        throw new BusinessRuleException(
          `Conflicto espacial preventivo (RF-APR-03): el espacio '${proposal.specificLocation}' ya fue asignado a otro evento en esa misma franja horaria.`,
        );
      }
    }

    const auditEntry = {
      actorId: actor.id,
      action: 'PROPOSAL_APPROVED',
      targetEntity: 'Event',
      targetId: eventId,
      payload: { title: proposal.title, buildingId: proposal.buildingId, location: proposal.specificLocation },
      ipAddress: normalizeIpAddress(ipAddress),
    };

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let shouldRetrySpaceChange = false;
        const completed = await this.unitOfWork.execute(async (tx) => {
          let snapshot: ModerationProposalTransitionSnapshot | undefined;
          const transitioned = await this.moderationRepository.approveProposal(
            eventId,
            {
              approverId: actor.id,
              now,
              expectedStartTime: proposalStartTime,
              expectedEndTime: proposalEndTime,
              expectedBuildingId: proposal.buildingId,
              expectedSpecificLocation: proposal.specificLocation,
              onSpaceChanged: () => {
                shouldRetrySpaceChange = true;
              },
              onTransitioned: (captured) => {
                snapshot = captured;
              },
            },
            auditEntry,
            tx,
          );

          if (shouldRetrySpaceChange) {
            return false;
          }
          if (!transitioned) {
            throw new ConflictException(
              `La propuesta '${eventId}' ya fue procesada concurrentemente por otro moderador.`,
            );
          }

          const drafts = [
            buildEventApprovedDraft({
              eventId,
              eventTitle: snapshot?.title ?? proposal.title,
              organizer: {
                id: snapshot?.organizerId ?? proposal.organizerId,
                email: snapshot?.organizerEmail ?? null,
              },
              stateVersion: snapshot?.stateVersion ?? 1,
            }),
          ];

          if (snapshot?.wasPendingRescheduleNotice && snapshot.confirmedAttendees.length > 0) {
            drafts.push(
              ...buildEventRescheduledDrafts({
                eventId,
                eventTitle: snapshot.title,
                startTime: snapshot.startTime,
                endTime: snapshot.endTime,
                buildingId: snapshot.buildingId,
                specificLocation: snapshot.specificLocation,
                modality: snapshot.modality,
                stateVersion: snapshot.stateVersion,
                recipients: snapshot.confirmedAttendees,
              }),
            );
          }

          await outboxWriter.enqueueBatch(tx, drafts);
          return true;
        });

        if (completed) {
          return;
        }
        if (!shouldRetrySpaceChange) {
          break;
        }
      }

      throw new ConflictException(
        `La propuesta '${eventId}' ya fue procesada concurrentemente por otro moderador.`,
      );
    }

    const transitioned = await this.moderationRepository.approveProposal(
      eventId,
      {
        approverId: actor.id,
        now,
        expectedStartTime: proposalStartTime,
        expectedEndTime: proposalEndTime,
        expectedBuildingId: proposal.buildingId,
        expectedSpecificLocation: proposal.specificLocation,
      },
      auditEntry,
    );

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
    const auditEntry = {
      actorId: actor.id,
      action: 'PROPOSAL_REJECTED',
      targetEntity: 'Event',
      targetId: eventId,
      payload: { title: proposal.title, reason: trimmedReason },
      ipAddress: normalizeIpAddress(ipAddress),
    };

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      await this.unitOfWork.execute(async (tx) => {
        let snapshot: ModerationProposalTransitionSnapshot | undefined;
        const transitioned = await this.moderationRepository.rejectProposal(
          eventId,
          trimmedReason,
          auditEntry,
          {
            rejectSelfOrganizerId: actor.id,
            onTransitioned: (captured) => {
              snapshot = captured;
            },
          },
          tx,
        );
        if (!transitioned) {
          throw new ConflictException(
            `La propuesta '${eventId}' ya fue procesada concurrentemente por otro moderador.`,
          );
        }

        await outboxWriter.enqueue(
          tx,
          buildEventRejectedDraft({
            eventId,
            eventTitle: snapshot?.title ?? proposal.title,
            organizer: {
              id: snapshot?.organizerId ?? proposal.organizerId,
              email: snapshot?.organizerEmail ?? null,
            },
            reason: trimmedReason,
            stateVersion: snapshot?.stateVersion ?? 1,
          }),
        );
      });
      return;
    }

    const transitioned = await this.moderationRepository.rejectProposal(eventId, trimmedReason, auditEntry, {
      rejectSelfOrganizerId: actor.id,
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
    const trimmedNotes = typeof dto.resolutionNotes === 'string' ? dto.resolutionNotes.trim() : '';
    const isTakedown = dto.action === 'DAR_DE_BAJA_EVENTO';
    if (isTakedown) {
      if (trimmedNotes.length < 10 || trimmedNotes.length > 500) {
        throw new BadRequestException(
          'Para dar de baja un evento las notas de resolución son obligatorias y deben tener entre 10 y 500 caracteres.',
        );
      }
    } else if (trimmedNotes.length < 10 || trimmedNotes.length > 1000) {
      throw new BadRequestException(
        'Las notas de resolución y fundamentación deben tener entre 10 y 1000 caracteres.',
      );
    }

    const report = await this.getReportById(reportId, actor);

    if (report.status === 'RESUELTO' || report.status === 'DESESTIMADO') {
      throw new ConflictException(`La denuncia '${reportId}' ya fue cerrada con estado '${report.status}'.`);
    }

    const clientIp = normalizeIpAddress(ipAddress);
    const nextStatus = isTakedown ? 'RESUELTO' : 'DESESTIMADO';

    const resolveAudit = isTakedown
      ? {
          actorId: actor.id,
          action: 'EVENT_TAKEN_DOWN_BY_MODERATION',
          targetEntity: 'Event',
          targetId: report.eventId,
          payload: { reportId, reason: report.reason, notes: trimmedNotes },
          ipAddress: clientIp,
        }
      : {
          actorId: actor.id,
          action: 'REPORT_DISMISSED',
          targetEntity: 'EventReport',
          targetId: reportId,
          payload: { eventId: report.eventId, notes: trimmedNotes },
          ipAddress: clientIp,
        };

    if (isTakedown && (!this.unitOfWork || !this.outboxWriter)) {
      throw new Error(
        'IUnitOfWork and ITransactionalOutboxWriter are required to cancel an event via moderation atomically.',
      );
    }

    const outcome =
      this.unitOfWork && this.outboxWriter
        ? await this.unitOfWork.execute(async (tx) => {
            const outboxWriter = this.outboxWriter!;
            let cancelledSnapshot: ModerationCancelledEventSnapshot | undefined;
            const res = await this.moderationRepository.resolveReport(
              reportId,
              nextStatus,
              actor.id,
              trimmedNotes,
              {
                ...(isTakedown
                  ? {
                      cancelEventId: report.eventId,
                      onEventCancelled: (snap) => {
                        cancelledSnapshot = snap;
                      },
                    }
                  : {}),
                audit: resolveAudit,
              },
              tx,
            );

            if (res === 'REPORT_CONFLICT') {
              throw new ConflictException(
                `La denuncia '${reportId}' ya fue cerrada concurrentemente por otro moderador.`,
              );
            }
            if (res === 'EVENT_NOT_FOUND') {
              throw new ResourceNotFoundException(`El evento '${report.eventId}' asociado a la denuncia no existe.`);
            }
            if (res === 'EVENT_TERMINAL') {
              throw new ConflictException(
                `El evento '${report.eventId}' ya está CANCELADO o ARCHIVADO y no admite baja; utiliza DESESTIMAR para cerrar la denuncia.`,
              );
            }

            if (res === 'RESOLVED' && isTakedown && cancelledSnapshot) {
              await outboxWriter.cancelPendingEventReminders(tx, report.eventId);
              const recipients = [
                ...(cancelledSnapshot.organizer ? [cancelledSnapshot.organizer] : []),
                ...cancelledSnapshot.confirmedAttendees,
              ];
              if (recipients.length > 0) {
                await outboxWriter.enqueueBatch(
                  tx,
                  buildEventCancelledDrafts({
                    eventId: cancelledSnapshot.eventId,
                    eventTitle: cancelledSnapshot.title,
                    reason: trimmedNotes,
                    startTime: cancelledSnapshot.startTime,
                    recipients,
                  }),
                );
              }
            }

            return res;
          })
        : await this.moderationRepository.resolveReport(reportId, nextStatus, actor.id, trimmedNotes, {
            ...(isTakedown ? { cancelEventId: report.eventId } : {}),
            audit: resolveAudit,
          });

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

  async setEventFeatured(
    eventId: string,
    featured: boolean,
    actor: ModerationActor,
    ipAddress?: string,
  ): Promise<SetEventFeaturedResponseDTO> {
    this.assertApprover(actor);

    const auditEntry = {
      actorId: actor.id,
      action: 'EVENT_FEATURED_CHANGED',
      targetEntity: 'Event',
      targetId: eventId,
      payload: { featured },
      ipAddress: normalizeIpAddress(ipAddress),
    };

    const outcome = this.unitOfWork
      ? await this.unitOfWork.execute((tx) =>
          this.moderationRepository.setEventFeatured(eventId, featured, actor.id, auditEntry, tx),
        )
      : await this.moderationRepository.setEventFeatured(eventId, featured, actor.id, auditEntry);

    if (outcome.status === 'NOT_FOUND') {
      throw new ResourceNotFoundException('Evento no encontrado.');
    }
    if (outcome.status === 'SELF_MODERATION') {
      throw new ForbiddenException(
        'No puedes destacar un evento organizado por ti mismo.',
        'ACCESS_DENIED',
      );
    }
    if (outcome.status === 'NOT_PUBLISHED') {
      throw new ConflictException('Solo pueden destacarse eventos publicados.');
    }

    return {
      id: outcome.id,
      isFeatured: outcome.isFeatured,
      featured: outcome.isFeatured,
      status: outcome.eventStatus,
      updatedAt: outcome.updatedAt.toISOString(),
      message: outcome.isFeatured
        ? 'Evento marcado como destacado institucionalmente.'
        : 'Evento retirado de destacados institucionales.',
    };
  }
}

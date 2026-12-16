import {
  buildNotificationIdempotencyKey,
  sha256Short,
  type OutboxEventType,
  type TransactionalNotificationDraft,
} from './outbox';

export interface NotificationRecipientTarget {
  id: string;
  email?: string | null;
}

function deduplicateRecipients(recipients: readonly NotificationRecipientTarget[]): NotificationRecipientTarget[] {
  const byId = new Map<string, NotificationRecipientTarget>();
  for (const recipient of recipients) {
    if (!recipient.id) continue;
    const existing = byId.get(recipient.id);
    if (!existing || (!existing.email && recipient.email)) {
      byId.set(recipient.id, { id: recipient.id, email: recipient.email ?? null });
    }
  }
  return [...byId.values()];
}

export function buildVerificationNotificationDraft(params: {
  userId: string;
  email: string;
  verificationToken: string;
  mode: 'register' | 'resend';
  linkUrl?: string | null;
}): TransactionalNotificationDraft {
  const discriminant =
    params.mode === 'register' ? 'register' : `resend:${sha256Short(params.verificationToken)}`;

  return {
    recipientId: params.userId,
    eventType: 'EMAIL_VERIFICATION',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'EMAIL_VERIFICATION',
      scopeId: params.userId,
      recipientId: params.userId,
      discriminant,
    }),
    title: 'Verifica tu correo institucional',
    message: `Usa este código para verificar tu cuenta en ECI-MyCampus: ${params.verificationToken}`,
    notificationType: 'VERIFICACION_CORREO',
    linkUrl: params.linkUrl ?? null,
    channel: 'EMAIL',
    email: params.email,
    payload: {
      eventType: 'EMAIL_VERIFICATION',
      mode: params.mode,
    },
  };
}

export function buildRegistrationConfirmedDraft(params: {
  registrationId: string;
  eventId: string;
  eventTitle: string;
  userId: string;
  userEmail?: string | null;
  cycleCount: number;
}): TransactionalNotificationDraft {
  return {
    recipientId: params.userId,
    eventType: 'REGISTRATION_CONFIRMED',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'REGISTRATION_CONFIRMED',
      scopeId: params.registrationId,
      recipientId: params.userId,
      discriminant: `c${params.cycleCount}`,
    }),
    title: 'Inscripción Confirmada',
    message: `Tu cupo para "${params.eventTitle}" ha sido reservado exitosamente.`,
    notificationType: 'RESERVA_CONFIRMADA',
    linkUrl: `/events/${params.eventId}`,
    channel: params.userEmail ? 'EMAIL' : 'IN_APP',
    email: params.userEmail ?? null,
    payload: {
      eventType: 'REGISTRATION_CONFIRMED',
      eventId: params.eventId,
      registrationId: params.registrationId,
      linkUrl: `/events/${params.eventId}`,
    },
  };
}

export function buildRegistrationCancelledDraft(params: {
  registrationId: string;
  eventId: string;
  eventTitle: string;
  userId: string;
  userEmail?: string | null;
  cycleCount: number;
}): TransactionalNotificationDraft {
  return {
    recipientId: params.userId,
    eventType: 'REGISTRATION_CANCELLED',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'REGISTRATION_CANCELLED',
      scopeId: params.registrationId,
      recipientId: params.userId,
      discriminant: `c${params.cycleCount}`,
    }),
    title: 'Inscripción Cancelada',
    message: `Has cancelado voluntariamente tu inscripción en "${params.eventTitle}". Tu cupo ha sido liberado.`,
    notificationType: 'INFO',
    linkUrl: `/events/${params.eventId}`,
    channel: params.userEmail ? 'EMAIL' : 'IN_APP',
    email: params.userEmail ?? null,
    payload: {
      eventType: 'REGISTRATION_CANCELLED',
      eventId: params.eventId,
      registrationId: params.registrationId,
      linkUrl: `/events/${params.eventId}`,
    },
  };
}

export function buildEventProposalSubmittedDrafts(params: {
  eventId: string;
  eventTitle: string;
  stateVersion: number;
  approvers: readonly NotificationRecipientTarget[];
}): TransactionalNotificationDraft[] {
  return deduplicateRecipients(params.approvers).map((recipient) => ({
    recipientId: recipient.id,
    eventType: 'EVENT_PROPOSAL_SUBMITTED',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'EVENT_PROPOSAL_SUBMITTED',
      scopeId: params.eventId,
      recipientId: recipient.id,
      discriminant: `sv${params.stateVersion}`,
    }),
    title: `Nueva propuesta por aprobar: ${params.eventTitle}`,
    message: `La propuesta "${params.eventTitle}" fue enviada a revisión de moderación.`,
    notificationType: 'MODERATION',
    linkUrl: '/admin/moderacion',
    channel: recipient.email ? 'EMAIL' : 'IN_APP',
    email: recipient.email ?? null,
    payload: {
      eventType: 'EVENT_PROPOSAL_SUBMITTED',
      eventId: params.eventId,
      linkUrl: '/admin/moderacion',
    },
  }));
}

export function buildEventApprovedDraft(params: {
  eventId: string;
  eventTitle: string;
  organizer: NotificationRecipientTarget;
  stateVersion: number;
}): TransactionalNotificationDraft {
  return {
    recipientId: params.organizer.id,
    eventType: 'EVENT_APPROVED',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'EVENT_APPROVED',
      scopeId: params.eventId,
      recipientId: params.organizer.id,
      discriminant: `sv${params.stateVersion}`,
    }),
    title: `Evento aprobado: ${params.eventTitle}`,
    message: `Tu evento "${params.eventTitle}" fue aprobado y ya es visible en el Radar.`,
    notificationType: 'EVENT_APPROVED',
    linkUrl: `/events/${params.eventId}`,
    channel: params.organizer.email ? 'EMAIL' : 'IN_APP',
    email: params.organizer.email ?? null,
    payload: {
      eventType: 'EVENT_APPROVED',
      eventId: params.eventId,
      linkUrl: `/events/${params.eventId}`,
    },
  };
}

export function buildEventRejectedDraft(params: {
  eventId: string;
  eventTitle: string;
  organizer: NotificationRecipientTarget;
  reason: string;
  stateVersion: number;
}): TransactionalNotificationDraft {
  return {
    recipientId: params.organizer.id,
    eventType: 'EVENT_REJECTED',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'EVENT_REJECTED',
      scopeId: params.eventId,
      recipientId: params.organizer.id,
      discriminant: `sv${params.stateVersion}`,
    }),
    title: `Evento rechazado: ${params.eventTitle}`,
    message: `Tu evento "${params.eventTitle}" fue rechazado. Motivo: ${params.reason}`,
    notificationType: 'EVENT_REJECTED',
    linkUrl: `/events/${params.eventId}`,
    channel: params.organizer.email ? 'EMAIL' : 'IN_APP',
    email: params.organizer.email ?? null,
    payload: {
      eventType: 'EVENT_REJECTED',
      eventId: params.eventId,
      reason: params.reason,
      linkUrl: `/events/${params.eventId}`,
    },
  };
}

export function buildEventCancelledDrafts(params: {
  eventId: string;
  eventTitle: string;
  reason?: string | null;
  recipients: readonly NotificationRecipientTarget[];
}): TransactionalNotificationDraft[] {
  const cleanReason = params.reason?.trim();
  const message = cleanReason
    ? `El evento "${params.eventTitle}" fue cancelado. Motivo: ${cleanReason}`
    : `El evento "${params.eventTitle}" fue cancelado.`;

  return deduplicateRecipients(params.recipients).map((recipient) => ({
    recipientId: recipient.id,
    eventType: 'EVENT_CANCELLED',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'EVENT_CANCELLED',
      scopeId: params.eventId,
      recipientId: recipient.id,
      discriminant: 'terminal',
    }),
    title: `Evento cancelado: ${params.eventTitle}`,
    message,
    notificationType: 'EVENT_CANCELLED',
    linkUrl: `/events/${params.eventId}`,
    channel: recipient.email ? 'EMAIL' : 'IN_APP',
    email: recipient.email ?? null,
    payload: {
      eventType: 'EVENT_CANCELLED',
      eventId: params.eventId,
      linkUrl: `/events/${params.eventId}`,
    },
  }));
}

export function buildEventExtendedDrafts(params: {
  eventId: string;
  eventTitle: string;
  newEndTime: Date;
  recipients: readonly NotificationRecipientTarget[];
}): TransactionalNotificationDraft[] {
  const endIso = params.newEndTime.toISOString();
  return deduplicateRecipients(params.recipients).map((recipient) => ({
    recipientId: recipient.id,
    eventType: 'EVENT_EXTENDED',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'EVENT_EXTENDED',
      scopeId: params.eventId,
      recipientId: recipient.id,
      discriminant: endIso,
    }),
    title: `Horario ampliado: ${params.eventTitle}`,
    message: `El evento "${params.eventTitle}" amplió su hora de finalización a ${endIso}.`,
    notificationType: 'EVENT_EXTENDED',
    linkUrl: `/events/${params.eventId}`,
    channel: recipient.email ? 'EMAIL' : 'IN_APP',
    email: recipient.email ?? null,
    payload: {
      eventType: 'EVENT_EXTENDED',
      eventId: params.eventId,
      newEndTime: endIso,
      linkUrl: `/events/${params.eventId}`,
    },
  }));
}

export function buildEventRescheduledDrafts(params: {
  eventId: string;
  eventTitle: string;
  startTime: Date;
  endTime: Date;
  buildingId: string;
  specificLocation: string;
  modality: string;
  stateVersion: number;
  recipients: readonly NotificationRecipientTarget[];
}): TransactionalNotificationDraft[] {
  return deduplicateRecipients(params.recipients).map((recipient) => ({
    recipientId: recipient.id,
    eventType: 'EVENT_RESCHEDULED',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'EVENT_RESCHEDULED',
      scopeId: params.eventId,
      recipientId: recipient.id,
      discriminant: `sv${params.stateVersion}`,
    }),
    title: `Reprogramación de evento: ${params.eventTitle}`,
    message: `El evento "${params.eventTitle}" actualizó su horario o ubicación a ${params.specificLocation}.`,
    notificationType: 'EVENT_RESCHEDULED',
    linkUrl: `/events/${params.eventId}`,
    channel: recipient.email ? 'EMAIL' : 'IN_APP',
    email: recipient.email ?? null,
    payload: {
      eventType: 'EVENT_RESCHEDULED',
      eventId: params.eventId,
      startTime: params.startTime.toISOString(),
      endTime: params.endTime.toISOString(),
      buildingId: params.buildingId,
      specificLocation: params.specificLocation,
      modality: params.modality,
      linkUrl: `/events/${params.eventId}`,
    },
  }));
}

export function buildReportThresholdAlertDrafts(params: {
  eventId: string;
  eventTitle: string;
  reportCount: number;
  triggeringReportId: string;
  approvers: readonly NotificationRecipientTarget[];
}): TransactionalNotificationDraft[] {
  return deduplicateRecipients(params.approvers).map((recipient) => ({
    recipientId: recipient.id,
    eventType: 'EVENT_REPORT_THRESHOLD_REACHED',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'EVENT_REPORT_THRESHOLD_REACHED',
      scopeId: params.eventId,
      recipientId: recipient.id,
      discriminant: `report:${params.triggeringReportId}`,
    }),
    title: `[ALERTA PRIORITARIA] Evento reportado (${params.reportCount}): ${params.eventTitle}`,
    message: `El evento "${params.eventTitle}" acumuló ${params.reportCount} reportes distintos y permanece PUBLICADO pendiente de revisión prioritaria.`,
    notificationType: 'ALERTA_PRIORITARIA',
    linkUrl: `/events/${params.eventId}`,
    channel: recipient.email ? 'EMAIL' : 'IN_APP',
    email: recipient.email ?? null,
    payload: {
      eventType: 'EVENT_REPORT_THRESHOLD_REACHED',
      eventId: params.eventId,
      reportCount: params.reportCount,
      linkUrl: `/events/${params.eventId}`,
    },
  }));
}

export function buildQaNewQuestionDraft(params: {
  questionId: string;
  eventId: string;
  eventTitle: string;
  organizer: NotificationRecipientTarget;
}): TransactionalNotificationDraft {
  return {
    recipientId: params.organizer.id,
    eventType: 'QA_NEW_QUESTION',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'QA_NEW_QUESTION',
      scopeId: params.questionId,
      recipientId: params.organizer.id,
      discriminant: 'created',
    }),
    title: `Nueva pregunta en tu evento: ${params.eventTitle}`,
    message: `Un miembro de la comunidad realizó una nueva pregunta logística en "${params.eventTitle}".`,
    notificationType: 'QA_NEW_QUESTION',
    linkUrl: `/events/${params.eventId}`,
    channel: params.organizer.email ? 'EMAIL' : 'IN_APP',
    email: params.organizer.email ?? null,
    payload: {
      eventType: 'QA_NEW_QUESTION',
      eventId: params.eventId,
      questionId: params.questionId,
      linkUrl: `/events/${params.eventId}`,
    },
  };
}

export function buildQaQuestionAnsweredDraft(params: {
  questionId: string;
  eventId: string;
  eventTitle: string;
  answer: string;
  author: NotificationRecipientTarget;
}): TransactionalNotificationDraft {
  return {
    recipientId: params.author.id,
    eventType: 'QA_QUESTION_ANSWERED',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'QA_QUESTION_ANSWERED',
      scopeId: params.questionId,
      recipientId: params.author.id,
      discriminant: sha256Short(params.answer),
    }),
    title: `Respondieron tu pregunta en ${params.eventTitle}`,
    message: `El organizador publicó una respuesta a tu consulta en "${params.eventTitle}".`,
    notificationType: 'QA_QUESTION_ANSWERED',
    linkUrl: `/events/${params.eventId}`,
    channel: params.author.email ? 'EMAIL' : 'IN_APP',
    email: params.author.email ?? null,
    payload: {
      eventType: 'QA_QUESTION_ANSWERED',
      eventId: params.eventId,
      questionId: params.questionId,
      linkUrl: `/events/${params.eventId}`,
    },
  };
}

export function buildOrganizerDeactivatedAlertDrafts(params: {
  deactivatedUserId: string;
  tokenVersion: number;
  revertedEvents: ReadonlyArray<{ id: string; title: string }>;
  recipients: readonly NotificationRecipientTarget[];
}): TransactionalNotificationDraft[] {
  const uniqueRecipients = deduplicateRecipients(params.recipients);
  const drafts: TransactionalNotificationDraft[] = [];

  for (const evt of params.revertedEvents) {
    const linkUrl = `/events/${evt.id}`;
    const eventType: OutboxEventType = 'USER_ORGANIZER_DEACTIVATED_ALERT';
    const title = `[ALERTA PRIORITARIA] Organizador desactivado: ${evt.title}`;
    const message = `El evento "${evt.title}" regresó a PENDIENTE_APROBACION por desactivación de su organizador y requiere reasignación o cierre.`;

    for (const recipient of uniqueRecipients) {
      drafts.push({
        recipientId: recipient.id,
        eventType,
        idempotencyKey: buildNotificationIdempotencyKey({
          eventType,
          scopeId: `${params.deactivatedUserId}:${evt.id}`,
          recipientId: recipient.id,
          discriminant: `tv${params.tokenVersion}`,
        }),
        title,
        message,
        notificationType: 'ALERTA_PRIORITARIA',
        linkUrl,
        channel: recipient.email ? 'EMAIL' : 'IN_APP',
        email: recipient.email ?? null,
        payload: {
          type: 'ALERTA_PRIORITARIA',
          eventType,
          eventId: evt.id,
          linkUrl,
        },
      });
    }
  }

  return drafts;
}

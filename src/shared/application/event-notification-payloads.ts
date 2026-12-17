import { formatBogotaDateTime } from '../utils/date-filter';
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
  startTime?: Date;
  endTime?: Date;
  specificLocation?: string;
  modality?: string;
}): TransactionalNotificationDraft {
  const startBogota = params.startTime ? formatBogotaDateTime(params.startTime) : undefined;
  const endBogota = params.endTime ? formatBogotaDateTime(params.endTime) : undefined;
  const locationLabel =
    params.modality === 'VIRTUAL' ? 'Modalidad virtual' : params.specificLocation?.trim();
  const scheduleParts = [
    ...(startBogota ? [`Inicio: ${startBogota}`] : []),
    ...(endBogota ? [`Fin: ${endBogota}`] : []),
    ...(locationLabel ? [`Lugar: ${locationLabel}`] : []),
  ];
  const message =
    scheduleParts.length > 0
      ? `Tu cupo para "${params.eventTitle}" ha sido reservado exitosamente. ${scheduleParts.join(' · ')}.`
      : `Tu cupo para "${params.eventTitle}" ha sido reservado exitosamente.`;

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
    message,
    notificationType: 'RESERVA_CONFIRMADA',
    linkUrl: `/events/${params.eventId}`,
    channel: params.userEmail ? 'EMAIL' : 'IN_APP',
    email: params.userEmail ?? null,
    createOutbox: Boolean(params.userEmail),
    payload: {
      eventType: 'REGISTRATION_CONFIRMED',
      eventId: params.eventId,
      registrationId: params.registrationId,
      ...(params.startTime ? { startTime: params.startTime.toISOString(), startTimeBogota: startBogota } : {}),
      ...(params.endTime ? { endTime: params.endTime.toISOString(), endTimeBogota: endBogota } : {}),
      ...(locationLabel ? { specificLocation: locationLabel } : {}),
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
    createOutbox: Boolean(params.userEmail),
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
    createOutbox: Boolean(recipient.email),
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
    createOutbox: Boolean(params.organizer.email),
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
    createOutbox: Boolean(params.organizer.email),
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
  reason: string;
  startTime?: Date;
  recipients: readonly NotificationRecipientTarget[];
}): TransactionalNotificationDraft[] {
  const cleanReason = params.reason.trim();
  if (!cleanReason) {
    throw new Error('EVENT_CANCELLED notification requires a non-empty cancellation reason (D-11)');
  }
  const startBogota = params.startTime ? formatBogotaDateTime(params.startTime) : undefined;
  const baseMessage = `El evento "${params.eventTitle}" fue cancelado. Motivo: ${cleanReason}`;
  const message = startBogota ? `${baseMessage} Fecha programada: ${startBogota}.` : baseMessage;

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
    createOutbox: Boolean(recipient.email),
    payload: {
      eventType: 'EVENT_CANCELLED',
      eventId: params.eventId,
      reason: cleanReason,
      ...(params.startTime ? { startTime: params.startTime.toISOString(), startTimeBogota: startBogota } : {}),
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
  const endBogota = formatBogotaDateTime(params.newEndTime);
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
    message: `El evento "${params.eventTitle}" amplió su hora de finalización a ${endBogota}.`,
    notificationType: 'EVENT_EXTENDED',
    linkUrl: `/events/${params.eventId}`,
    channel: recipient.email ? 'EMAIL' : 'IN_APP',
    email: recipient.email ?? null,
    createOutbox: Boolean(recipient.email),
    payload: {
      eventType: 'EVENT_EXTENDED',
      eventId: params.eventId,
      newEndTime: endIso,
      newEndTimeBogota: endBogota,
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
  const startBogota = formatBogotaDateTime(params.startTime);
  const endBogota = formatBogotaDateTime(params.endTime);
  const locationLabel =
    params.modality === 'VIRTUAL' ? 'Modalidad virtual' : params.specificLocation.trim() || params.buildingId;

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
    message: `El evento "${params.eventTitle}" actualizó su programación a ${startBogota} (hasta ${endBogota}) en ${locationLabel}.`,
    notificationType: 'EVENT_RESCHEDULED',
    linkUrl: `/events/${params.eventId}`,
    channel: recipient.email ? 'EMAIL' : 'IN_APP',
    email: recipient.email ?? null,
    createOutbox: Boolean(recipient.email),
    payload: {
      eventType: 'EVENT_RESCHEDULED',
      eventId: params.eventId,
      startTime: params.startTime.toISOString(),
      endTime: params.endTime.toISOString(),
      startTimeBogota: startBogota,
      endTimeBogota: endBogota,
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
    createOutbox: Boolean(recipient.email),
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
    createOutbox: Boolean(params.organizer.email),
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
    createOutbox: Boolean(params.author.email),
    payload: {
      eventType: 'QA_QUESTION_ANSWERED',
      eventId: params.eventId,
      questionId: params.questionId,
      linkUrl: `/events/${params.eventId}`,
    },
  };
}

export function buildQaAnswerEditedDraft(params: {
  questionId: string;
  eventId: string;
  eventTitle: string;
  answer: string;
  answerUpdatedAt: Date;
  author: NotificationRecipientTarget;
}): TransactionalNotificationDraft {
  return {
    recipientId: params.author.id,
    eventType: 'QA_ANSWER_EDITED',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'QA_ANSWER_EDITED',
      scopeId: params.questionId,
      recipientId: params.author.id,
      discriminant: sha256Short(`${params.answer}:${params.answerUpdatedAt.toISOString()}`),
    }),
    title: `Respuesta actualizada en ${params.eventTitle}`,
    message: `El organizador actualizó la respuesta a tu consulta en "${params.eventTitle}".`,
    notificationType: 'QA_ANSWER_EDITED',
    linkUrl: `/events/${params.eventId}`,
    channel: params.author.email ? 'EMAIL' : 'IN_APP',
    email: params.author.email ?? null,
    createOutbox: Boolean(params.author.email),
    payload: {
      eventType: 'QA_ANSWER_EDITED',
      eventId: params.eventId,
      questionId: params.questionId,
      linkUrl: `/events/${params.eventId}`,
    },
  };
}

export function buildEventReminder1hDraft(params: {
  registrationId: string;
  eventId: string;
  eventTitle: string;
  startTime: Date;
  endTime: Date;
  specificLocation: string;
  modality: string;
  userId: string;
  userEmail?: string | null;
  emailReminders: boolean;
  cycleCount: number;
}): TransactionalNotificationDraft {
  const startBogota = formatBogotaDateTime(params.startTime);
  const endBogota = formatBogotaDateTime(params.endTime);
  const locationLabel =
    params.modality === 'VIRTUAL' ? 'Modalidad virtual' : params.specificLocation.trim();
  const shouldSendEmail = Boolean(params.emailReminders && params.userEmail);

  return {
    recipientId: params.userId,
    eventType: 'EVENT_REMINDER_1H',
    idempotencyKey: buildNotificationIdempotencyKey({
      eventType: 'EVENT_REMINDER_1H',
      scopeId: params.registrationId,
      recipientId: params.userId,
      discriminant: `c${params.cycleCount}`,
    }),
    title: `Recordatorio: ${params.eventTitle} inicia pronto`,
    message: `Tu evento "${params.eventTitle}" inicia el ${startBogota} (hasta ${endBogota})${locationLabel ? ` en ${locationLabel}` : ''}.`,
    notificationType: 'RECORDATORIO',
    linkUrl: `/events/${params.eventId}`,
    channel: shouldSendEmail ? 'EMAIL' : 'IN_APP',
    email: shouldSendEmail ? (params.userEmail ?? null) : null,
    createInApp: true,
    createOutbox: shouldSendEmail,
    payload: {
      eventType: 'EVENT_REMINDER_1H',
      eventId: params.eventId,
      registrationId: params.registrationId,
      startTime: params.startTime.toISOString(),
      endTime: params.endTime.toISOString(),
      startTimeBogota: startBogota,
      endTimeBogota: endBogota,
      ...(locationLabel ? { specificLocation: locationLabel } : {}),
      modality: params.modality,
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
        createOutbox: Boolean(recipient.email),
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

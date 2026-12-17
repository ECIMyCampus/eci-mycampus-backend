import {
  buildQaAnswerEditedDraft,
  buildQaNewQuestionDraft,
  buildQaQuestionAnsweredDraft,
} from '../../../../shared/application/event-notification-payloads';
import type { ITransactionalOutboxWriter } from '../../../../shared/application/outbox';
import type {
  TextModerationContentKind,
  TextModerationPort,
} from '../../../../shared/application/text-moderation';
import type { IUnitOfWork, TransactionContext } from '../../../../shared/application/unit-of-work';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import { evaluateSpanishColombiaLexicon } from '../../models/domain/spanish-colombia-lexical-moderator';
import type {
  EventQuestionResponseDTO,
  QuestionVisibilityResponseDTO,
} from '../../models/dto/qa.dto';
import type {
  IQaRepository,
  QaEventSummary,
  QaQuestionRecord,
  QaQuestionWithEvent,
} from '../../repositories/qa.repository';
import type {
  IQaService,
  ListEventQuestionsOptions,
  QaViewer,
  SetQuestionVisibilityInput,
} from '../qa.service';

export class QaServiceImpl implements IQaService {
  private readonly textModeration: TextModerationPort;

  constructor(
    private readonly qaRepository: IQaRepository,
    private readonly clock: () => Date = () => new Date(),
    private readonly unitOfWork?: IUnitOfWork,
    private readonly outboxWriter?: ITransactionalOutboxWriter,
    textModerationPort?: TextModerationPort,
  ) {
    this.textModeration =
      textModerationPort ?? {
        moderate: async ({ text }) => {
          const lexical = evaluateSpanishColombiaLexicon(text);
          return {
            allowed: lexical.allowed,
            source: 'lexical',
            degraded: false,
            ...(lexical.reason ? { reason: lexical.reason } : {}),
          };
        },
      };
  }

  private async moderateTextOrReject(text: string, contentKind: TextModerationContentKind): Promise<void> {
    const decision = await this.textModeration.moderate({ text, contentKind });
    if (!decision.allowed) {
      throw new BadRequestException(
        contentKind === 'qa_question'
          ? 'Tu pregunta contiene lenguaje no permitido. Revísala.'
          : 'Tu respuesta contiene lenguaje no permitido. Revísala.',
      );
    }
  }

  private assertCanAskOnEvent(event: QaEventSummary | null, eventId: string): QaEventSummary {
    if (!event) {
      throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
    }
    if (event.status === 'CANCELADO' || event.status === 'ARCHIVADO') {
      throw new ConflictException('Este evento ya no admite preguntas.');
    }
    if (event.status !== 'PUBLICADO') {
      throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
    }
    return event;
  }

  private assertCanUpsertAnswer(
    q: QaQuestionWithEvent | null,
    questionId: string,
    responderUserId: string,
    mode: 'create' | 'edit',
  ): QaQuestionWithEvent {
    if (!q || !q.isPublic) {
      throw new ResourceNotFoundException(`Pregunta con ID '${questionId}' no encontrada.`);
    }

    // MC-QA-RF-02A / CI-05 / D-51: exclusively the event organizer may answer or edit Q&A replies.
    if (q.event.organizerId !== responderUserId) {
      throw new ForbiddenException('Solo el organizador de la actividad puede responder preguntas logísticas.');
    }

    if (q.event.status === 'CANCELADO' || q.event.status === 'ARCHIVADO') {
      throw new ConflictException('No se pueden responder preguntas de una actividad cancelada o archivada.');
    }

    if (mode === 'create' && q.answer !== undefined && q.answer !== null) {
      throw new ConflictException('Esta pregunta ya cuenta con una respuesta. Utiliza la edición para modificarla.');
    }

    if (mode === 'edit' && (q.answer === undefined || q.answer === null)) {
      throw new ConflictException('La pregunta aún no tiene una respuesta para editar.');
    }

    return q;
  }

  async getQuestionsByEvent(
    eventId: string,
    viewer?: QaViewer | null,
    options: ListEventQuestionsOptions = {},
  ): Promise<EventQuestionResponseDTO[]> {
    const event = await this.qaRepository.findEventSummaryById(eventId);

    if (!event) {
      throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
    }

    if (event.status === 'BORRADOR') {
      if (viewer == null || event.organizerId !== viewer.id) {
        throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
      }
    } else if (event.status !== 'PUBLICADO') {
      const canSeeUnpublished =
        viewer != null &&
        (event.organizerId === viewer.id ||
          viewer.permissions.includes('APROBADOR') ||
          viewer.permissions.includes('ADMINISTRADOR'));
      if (!canSeeUnpublished) {
        throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
      }
    }

    if (options.includeHidden) {
      const canViewHidden =
        viewer != null &&
        (event.organizerId === viewer.id || viewer.permissions.includes('APROBADOR'));
      if (!canViewHidden) {
        throw new ForbiddenException('No tienes permiso para consultar preguntas ocultas.');
      }
      const allRows = this.qaRepository.findAllQuestionsByEvent
        ? await this.qaRepository.findAllQuestionsByEvent(eventId)
        : await this.qaRepository.findPublicQuestionsByEvent(eventId);
      return allRows.map((row) => this.toResponseDto(row));
    }

    const rows = await this.qaRepository.findPublicQuestionsByEvent(eventId);
    return rows.map((row) => this.toResponseDto(row));
  }

  async askQuestion(
    eventId: string,
    userId: string,
    authorName: string,
    question: string,
  ): Promise<EventQuestionResponseDTO> {
    const cleanQuestion = question.trim();

    const preCheckEvent = await this.qaRepository.findEventSummaryById(eventId);
    this.assertCanAskOnEvent(preCheckEvent, eventId);

    // Run external text moderation strictly outside database transactions (PgBouncer safe).
    await this.moderateTextOrReject(cleanQuestion, 'qa_question');

    if (this.unitOfWork && this.outboxWriter) {
      const outboxWriter = this.outboxWriter;
      const row = await this.unitOfWork.execute(async (tx) => {
        const event = this.assertCanAskOnEvent(
          await this.qaRepository.findEventSummaryById(eventId, tx),
          eventId,
        );

        const created = await this.qaRepository.createQuestion(
          {
            eventId,
            userId,
            authorName,
            question: cleanQuestion,
            isPublic: true,
          },
          tx,
        );

        if (event.organizerId !== userId) {
          await outboxWriter.enqueue(
            tx,
            buildQaNewQuestionDraft({
              questionId: created.id,
              eventId,
              eventTitle: event.title ?? 'Evento',
              organizer: { id: event.organizerId, email: event.organizerEmail ?? null },
            }),
          );
        }

        return created;
      });
      return this.toResponseDto(row);
    }

    const event = this.assertCanAskOnEvent(
      await this.qaRepository.findEventSummaryById(eventId),
      eventId,
    );

    const row = await this.qaRepository.createQuestion({
      eventId,
      userId,
      authorName,
      question: cleanQuestion,
      isPublic: true,
    });

    if (this.outboxWriter && this.unitOfWork === undefined && event.organizerId !== userId) {
      // Without unitOfWork no transactional outbox enqueue is possible; guarded by container wiring in production.
    }

    return this.toResponseDto(row);
  }

  private async upsertAnswer(params: {
    questionId: string;
    answer: string;
    responderUserId: string;
    mode: 'create' | 'edit';
  }): Promise<EventQuestionResponseDTO> {
    const cleanAnswer = params.answer.trim();
    const preCheckQuestion = await this.qaRepository.findQuestionWithEventById(params.questionId);
    this.assertCanUpsertAnswer(preCheckQuestion, params.questionId, params.responderUserId, params.mode);

    // Run external moderation strictly before opening any ACID transaction.
    await this.moderateTextOrReject(cleanAnswer, 'qa_answer');

    const timestamp = this.clock();

    const executePersistence = async (tx?: TransactionContext): Promise<QaQuestionRecord> => {
      if (tx) {
        await this.qaRepository.lockQuestionForUpdate?.(params.questionId, tx);
      }
      const q = this.assertCanUpsertAnswer(
        await this.qaRepository.findQuestionWithEventById(params.questionId, tx),
        params.questionId,
        params.responderUserId,
        params.mode,
      );

      let saved: QaQuestionRecord;
      if (params.mode === 'create') {
        saved = await this.qaRepository.answerQuestion(
          {
            questionId: params.questionId,
            answer: cleanAnswer,
            answeredBy: params.responderUserId,
            answeredAt: timestamp,
          },
          tx,
        );
      } else {
        if (!this.qaRepository.editAnswer) {
          throw new Error('QA repository does not implement editAnswer.');
        }
        saved = await this.qaRepository.editAnswer(
          {
            questionId: params.questionId,
            answer: cleanAnswer,
            answeredBy: params.responderUserId,
            answerUpdatedAt: timestamp,
          },
          tx,
        );
      }

      if (tx && this.outboxWriter) {
        const authorId = q.userId ?? saved.userId;
        const draft =
          params.mode === 'create'
            ? buildQaQuestionAnsweredDraft({
                questionId: saved.id,
                eventId: saved.eventId,
                eventTitle: q.event.title ?? 'Evento',
                answer: cleanAnswer,
                author: { id: authorId, email: q.authorEmail ?? null },
              })
            : buildQaAnswerEditedDraft({
                questionId: saved.id,
                eventId: saved.eventId,
                eventTitle: q.event.title ?? 'Evento',
                answer: cleanAnswer,
                answerUpdatedAt: timestamp,
                author: { id: authorId, email: q.authorEmail ?? null },
              });
        await this.outboxWriter.enqueue(tx, draft);
      }

      return saved;
    };

    const result = this.unitOfWork
      ? await this.unitOfWork.execute(executePersistence)
      : await executePersistence();

    return this.toResponseDto(result);
  }

  async answerQuestion(
    questionId: string,
    answer: string,
    responderUserId: string,
  ): Promise<EventQuestionResponseDTO> {
    return this.upsertAnswer({
      questionId,
      answer,
      responderUserId,
      mode: 'create',
    });
  }

  async editAnswer(
    questionId: string,
    answer: string,
    responderUserId: string,
  ): Promise<EventQuestionResponseDTO> {
    return this.upsertAnswer({
      questionId,
      answer,
      responderUserId,
      mode: 'edit',
    });
  }

  async setQuestionVisibility(
    questionId: string,
    input: SetQuestionVisibilityInput,
    actor: QaViewer,
    ipAddress = 'internal',
  ): Promise<QuestionVisibilityResponseDTO> {
    const cleanReason = input.reason?.trim();
    if (input.hidden && (!cleanReason || cleanReason.length < 5 || cleanReason.length > 300)) {
      throw new BadRequestException('Indica brevemente por qué ocultas la pregunta (5 a 300 caracteres).');
    }

    const moderatedAt = this.clock();

    const executeVisibilityChange = async (
      tx?: TransactionContext,
    ): Promise<QuestionVisibilityResponseDTO> => {
      if (tx) {
        await this.qaRepository.lockQuestionForUpdate?.(questionId, tx);
      }
      const q = await this.qaRepository.findQuestionWithEventById(questionId, tx);
      if (!q) {
        throw new ResourceNotFoundException(`Pregunta con ID '${questionId}' no encontrada.`);
      }

      const isOrganizer = q.event.organizerId === actor.id;
      const isApprover = actor.permissions.includes('APROBADOR');
      if (!isOrganizer && !isApprover) {
        throw new ForbiddenException('No tienes permiso para moderar esta pregunta.');
      }

      if (!this.qaRepository.setQuestionVisibility) {
        throw new Error('QA repository does not implement setQuestionVisibility.');
      }

      const previousHidden = !q.isPublic;
      const updated = await this.qaRepository.setQuestionVisibility(
        {
          questionId,
          isPublic: !input.hidden,
          moderationReason: input.hidden ? cleanReason! : null,
          moderatedBy: actor.id,
          moderatedAt,
        },
        tx,
      );

      if (this.qaRepository.logVisibilityAudit) {
        await this.qaRepository.logVisibilityAudit(
          {
            actorId: actor.id,
            questionId,
            eventId: q.eventId,
            isHidden: input.hidden,
            previousHidden,
            ...(input.hidden && cleanReason ? { reason: cleanReason } : {}),
            ipAddress,
          },
          tx,
        );
      }

      return {
        questionId: updated.id,
        isHidden: !updated.isPublic,
        moderationReason: updated.moderationReason ?? null,
        moderatedAt: updated.moderatedAt?.toISOString() ?? moderatedAt.toISOString(),
      };
    };

    return this.unitOfWork
      ? this.unitOfWork.execute(executeVisibilityChange)
      : executeVisibilityChange();
  }

  private toResponseDto(row: QaQuestionRecord): EventQuestionResponseDTO {
    return {
      id: row.id,
      eventId: row.eventId,
      userId: row.userId,
      authorName: row.authorName,
      question: row.question,
      answer: row.answer,
      answeredBy: row.answeredBy,
      answeredAt: row.answeredAt?.toISOString() ?? null,
      isEdited: row.isEdited ?? false,
      answerUpdatedAt: row.answerUpdatedAt?.toISOString() ?? row.answeredAt?.toISOString() ?? null,
      isPublic: row.isPublic,
      isHidden: !row.isPublic,
      moderationReason: row.moderationReason ?? null,
      moderatedAt: row.moderatedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }
}

export type { QaViewer };

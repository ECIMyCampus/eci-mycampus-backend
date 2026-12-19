import type { Prisma, PrismaClient } from '@prisma/client';
import type { TransactionContext } from '../../../../shared/application/unit-of-work';
import { unwrapTransactionClient } from '../../../../shared/persistence/prisma-transaction';
import { getAuditCorrelationFields } from '../../../../shared/persistence/prisma-audit-correlation';
import type {
  AnswerQaQuestionParams,
  CreateQaQuestionParams,
  EditQaAnswerParams,
  IQaRepository,
  QaEventSummary,
  QaQuestionRecord,
  QaQuestionWithEvent,
  QaVisibilityAuditParams,
  SetQaVisibilityParams,
} from '../qa.repository';

export class PrismaQaRepository implements IQaRepository {
  constructor(private readonly prisma: PrismaClient) {}

  private resolveDb(tx?: TransactionContext): PrismaClient | Prisma.TransactionClient {
    return tx ? unwrapTransactionClient<Prisma.TransactionClient>(tx) : this.prisma;
  }

  async findEventSummaryById(eventId: string, tx?: TransactionContext): Promise<QaEventSummary | null> {
    const row = await this.resolveDb(tx).event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        title: true,
        status: true,
        organizerId: true,
        organizer: { select: { email: true } },
      },
    });
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      organizerId: row.organizerId,
      organizerEmail: row.organizer?.email ?? null,
    };
  }

  async findPublicQuestionsByEvent(eventId: string): Promise<QaQuestionRecord[]> {
    return this.prisma.eventQuestion.findMany({
      where: { eventId, isPublic: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findAllQuestionsByEvent(eventId: string): Promise<QaQuestionRecord[]> {
    return this.prisma.eventQuestion.findMany({
      where: { eventId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createQuestion(params: CreateQaQuestionParams, tx?: TransactionContext): Promise<QaQuestionRecord> {
    return this.resolveDb(tx).eventQuestion.create({
      data: {
        eventId: params.eventId,
        userId: params.userId,
        authorName: params.authorName,
        question: params.question,
        isPublic: params.isPublic,
      },
    });
  }

  async lockQuestionForUpdate(questionId: string, tx: TransactionContext): Promise<void> {
    const db = this.resolveDb(tx);
    await db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "events_schema"."event_questions" WHERE id = ${questionId} FOR UPDATE
    `;
  }

  async findQuestionWithEventById(
    questionId: string,
    tx?: TransactionContext,
  ): Promise<QaQuestionWithEvent | null> {
    const row = await this.resolveDb(tx).eventQuestion.findUnique({
      where: { id: questionId },
      select: {
        id: true,
        eventId: true,
        userId: true,
        answer: true,
        answeredAt: true,
        isEdited: true,
        answerUpdatedAt: true,
        isPublic: true,
        moderationReason: true,
        moderatedAt: true,
        author: { select: { email: true } },
        event: { select: { title: true, organizerId: true, status: true } },
      },
    });
    if (!row) return null;
    return {
      id: row.id,
      eventId: row.eventId,
      userId: row.userId,
      authorEmail: row.author?.email ?? null,
      ...(row.answer !== undefined ? { answer: row.answer } : {}),
      ...(row.answeredAt !== undefined ? { answeredAt: row.answeredAt } : {}),
      ...(row.isEdited !== undefined ? { isEdited: row.isEdited } : {}),
      ...(row.answerUpdatedAt !== undefined ? { answerUpdatedAt: row.answerUpdatedAt } : {}),
      isPublic: row.isPublic,
      ...(row.moderationReason !== undefined ? { moderationReason: row.moderationReason } : {}),
      ...(row.moderatedAt !== undefined ? { moderatedAt: row.moderatedAt } : {}),
      event: {
        title: row.event.title,
        organizerId: row.event.organizerId,
        status: row.event.status,
      },
    };
  }

  async answerQuestion(params: AnswerQaQuestionParams, tx?: TransactionContext): Promise<QaQuestionRecord> {
    return this.resolveDb(tx).eventQuestion.update({
      where: { id: params.questionId },
      data: {
        answer: params.answer,
        answeredBy: params.answeredBy,
        answeredAt: params.answeredAt,
      },
    });
  }

  async editAnswer(params: EditQaAnswerParams, tx: TransactionContext): Promise<QaQuestionRecord> {
    return this.resolveDb(tx).eventQuestion.update({
      where: { id: params.questionId },
      data: {
        answer: params.answer,
        answeredBy: params.answeredBy,
        isEdited: true,
        answerUpdatedAt: params.answerUpdatedAt,
      },
    });
  }

  async setQuestionVisibility(params: SetQaVisibilityParams, tx: TransactionContext): Promise<QaQuestionRecord> {
    return this.resolveDb(tx).eventQuestion.update({
      where: { id: params.questionId },
      data: {
        isPublic: params.isPublic,
        moderationReason: params.moderationReason,
        moderatedBy: params.moderatedBy,
        moderatedAt: params.moderatedAt,
      },
    });
  }

  async logVisibilityAudit(params: QaVisibilityAuditParams, tx: TransactionContext): Promise<void> {
    await this.resolveDb(tx).auditLog.create({
      data: {
        actorId: params.actorId,
        action: 'QA_QUESTION_VISIBILITY_CHANGED',
        targetEntity: 'EventQuestion',
        targetId: params.questionId,
        payload: {
          eventId: params.eventId,
          isHidden: params.isHidden,
          previousHidden: params.previousHidden,
          ...(params.reason ? { reason: params.reason } : {}),
        },
        ipAddress: params.ipAddress,
        ...getAuditCorrelationFields(),
      },
    });
  }
}

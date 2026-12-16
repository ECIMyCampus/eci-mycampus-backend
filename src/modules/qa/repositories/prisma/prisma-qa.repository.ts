import type { Prisma, PrismaClient } from '@prisma/client';
import type { TransactionContext } from '../../../../shared/application/unit-of-work';
import { unwrapTransactionClient } from '../../../../shared/persistence/prisma-transaction';
import type {
  AnswerQaQuestionParams,
  CreateQaQuestionParams,
  IQaRepository,
  QaEventSummary,
  QaQuestionRecord,
  QaQuestionWithEvent,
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
        isPublic: true,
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
      isPublic: row.isPublic,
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
}

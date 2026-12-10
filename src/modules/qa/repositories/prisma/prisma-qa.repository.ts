import type { PrismaClient } from '@prisma/client';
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

  async findEventSummaryById(eventId: string): Promise<QaEventSummary | null> {
    return this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, status: true, organizerId: true },
    });
  }

  async findPublicQuestionsByEvent(eventId: string): Promise<QaQuestionRecord[]> {
    return this.prisma.eventQuestion.findMany({
      where: { eventId, isPublic: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createQuestion(params: CreateQaQuestionParams): Promise<QaQuestionRecord> {
    return this.prisma.eventQuestion.create({
      data: {
        eventId: params.eventId,
        userId: params.userId,
        authorName: params.authorName,
        question: params.question,
        isPublic: params.isPublic,
      },
    });
  }

  async findQuestionWithEventById(questionId: string): Promise<QaQuestionWithEvent | null> {
    return this.prisma.eventQuestion.findUnique({
      where: { id: questionId },
      select: {
        id: true,
        eventId: true,
        isPublic: true,
        event: { select: { organizerId: true, status: true } },
      },
    });
  }

  async answerQuestion(params: AnswerQaQuestionParams): Promise<QaQuestionRecord> {
    return this.prisma.eventQuestion.update({
      where: { id: params.questionId },
      data: {
        answer: params.answer,
        answeredBy: params.answeredBy,
        answeredAt: params.answeredAt,
      },
    });
  }
}

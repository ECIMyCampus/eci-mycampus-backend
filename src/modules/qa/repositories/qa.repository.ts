import type { TransactionContext } from '../../../shared/application/unit-of-work';

export interface QaEventSummary {
  id: string;
  title?: string;
  status: string;
  organizerId: string;
  organizerEmail?: string | null;
}

export interface QaQuestionRecord {
  id: string;
  eventId: string;
  userId: string;
  authorName: string;
  question: string;
  answer: string | null;
  answeredBy: string | null;
  answeredAt: Date | null;
  isPublic: boolean;
  createdAt: Date;
}

export interface QaQuestionWithEvent {
  id: string;
  eventId: string;
  userId?: string;
  authorEmail?: string | null;
  isPublic: boolean;
  event: {
    title?: string;
    organizerId: string;
    status: string;
  };
}

export interface CreateQaQuestionParams {
  eventId: string;
  userId: string;
  authorName: string;
  question: string;
  isPublic: boolean;
}

export interface AnswerQaQuestionParams {
  questionId: string;
  answer: string;
  answeredBy: string;
  answeredAt: Date;
}

export interface IQaRepository {
  findEventSummaryById(eventId: string, tx?: TransactionContext): Promise<QaEventSummary | null>;
  findPublicQuestionsByEvent(eventId: string): Promise<QaQuestionRecord[]>;
  createQuestion(params: CreateQaQuestionParams, tx?: TransactionContext): Promise<QaQuestionRecord>;
  findQuestionWithEventById(questionId: string, tx?: TransactionContext): Promise<QaQuestionWithEvent | null>;
  answerQuestion(params: AnswerQaQuestionParams, tx?: TransactionContext): Promise<QaQuestionRecord>;
}

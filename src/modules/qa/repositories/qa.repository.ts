export interface QaEventSummary {
  id: string;
  status: string;
  organizerId: string;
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
  isPublic: boolean;
  event: {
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
  findEventSummaryById(eventId: string): Promise<QaEventSummary | null>;
  findPublicQuestionsByEvent(eventId: string): Promise<QaQuestionRecord[]>;
  createQuestion(params: CreateQaQuestionParams): Promise<QaQuestionRecord>;
  findQuestionWithEventById(questionId: string): Promise<QaQuestionWithEvent | null>;
  answerQuestion(params: AnswerQaQuestionParams): Promise<QaQuestionRecord>;
}

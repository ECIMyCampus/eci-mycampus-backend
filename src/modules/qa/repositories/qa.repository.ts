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
  isEdited?: boolean;
  answerUpdatedAt?: Date | null;
  isPublic: boolean;
  moderationReason?: string | null;
  moderatedBy?: string | null;
  moderatedAt?: Date | null;
  createdAt: Date;
}

export interface QaQuestionWithEvent {
  id: string;
  eventId: string;
  userId?: string;
  authorEmail?: string | null;
  answer?: string | null;
  answeredAt?: Date | null;
  isEdited?: boolean;
  answerUpdatedAt?: Date | null;
  isPublic: boolean;
  moderationReason?: string | null;
  moderatedAt?: Date | null;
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

export interface EditQaAnswerParams {
  questionId: string;
  answer: string;
  answeredBy: string;
  answerUpdatedAt: Date;
}

export interface SetQaVisibilityParams {
  questionId: string;
  isPublic: boolean;
  moderationReason: string | null;
  moderatedBy: string;
  moderatedAt: Date;
}

export interface QaVisibilityAuditParams {
  actorId: string;
  questionId: string;
  eventId: string;
  isHidden: boolean;
  previousHidden: boolean;
  reason?: string;
  ipAddress: string;
}

export interface IQaRepository {
  findEventSummaryById(eventId: string, tx?: TransactionContext): Promise<QaEventSummary | null>;
  findPublicQuestionsByEvent(eventId: string): Promise<QaQuestionRecord[]>;
  findAllQuestionsByEvent?(eventId: string): Promise<QaQuestionRecord[]>;
  createQuestion(params: CreateQaQuestionParams, tx?: TransactionContext): Promise<QaQuestionRecord>;
  lockQuestionForUpdate?(questionId: string, tx: TransactionContext): Promise<void>;
  findQuestionWithEventById(questionId: string, tx?: TransactionContext): Promise<QaQuestionWithEvent | null>;
  answerQuestion(params: AnswerQaQuestionParams, tx?: TransactionContext): Promise<QaQuestionRecord>;
  editAnswer?(params: EditQaAnswerParams, tx?: TransactionContext): Promise<QaQuestionRecord>;
  setQuestionVisibility?(params: SetQaVisibilityParams, tx?: TransactionContext): Promise<QaQuestionRecord>;
  logVisibilityAudit?(params: QaVisibilityAuditParams, tx?: TransactionContext): Promise<void>;
}

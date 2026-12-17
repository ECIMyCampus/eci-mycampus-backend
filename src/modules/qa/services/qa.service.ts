import type { Actor } from '../../../shared/security/identity';
import type {
  EventQuestionResponseDTO,
  QuestionVisibilityResponseDTO,
} from '../models/dto/qa.dto';

export type QaViewer = Pick<Actor, 'id' | 'permissions'>;

export interface ListEventQuestionsOptions {
  includeHidden?: boolean;
}

export interface SetQuestionVisibilityInput {
  hidden: boolean;
  reason?: string;
}

export interface IQaService {
  getQuestionsByEvent(
    eventId: string,
    viewer?: QaViewer | null,
    options?: ListEventQuestionsOptions,
  ): Promise<EventQuestionResponseDTO[]>;
  askQuestion(
    eventId: string,
    userId: string,
    authorName: string,
    question: string,
  ): Promise<EventQuestionResponseDTO>;
  answerQuestion(
    questionId: string,
    answer: string,
    responderUserId: string,
  ): Promise<EventQuestionResponseDTO>;
  editAnswer(
    questionId: string,
    answer: string,
    responderUserId: string,
  ): Promise<EventQuestionResponseDTO>;
  setQuestionVisibility(
    questionId: string,
    input: SetQuestionVisibilityInput,
    actor: QaViewer,
    ipAddress?: string,
  ): Promise<QuestionVisibilityResponseDTO>;
}

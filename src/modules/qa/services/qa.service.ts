import type { Actor } from '../../../shared/security/identity';
import type { EventQuestionResponseDTO } from '../models/dto/qa.dto';

export type QaViewer = Pick<Actor, 'id' | 'permissions'>;

export interface IQaService {
  getQuestionsByEvent(eventId: string, viewer?: QaViewer | null): Promise<EventQuestionResponseDTO[]>;
  askQuestion(eventId: string, userId: string, authorName: string, question: string): Promise<EventQuestionResponseDTO>;
  answerQuestion(questionId: string, answer: string, responderUserId: string): Promise<EventQuestionResponseDTO>;
}

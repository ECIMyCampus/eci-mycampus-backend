import type { FastifyReply, FastifyRequest } from 'fastify';
import { currentActor } from '../../../shared/security/auth.guard';
import type {
  AnswerQuestionRequestDTO,
  AskQuestionRequestDTO,
  ListQuestionsQueryDTO,
  SetQuestionVisibilityRequestDTO,
} from '../models/dto/qa.dto';
import type { IQaService } from '../services/qa.service';

interface EventIdParam {
  id: string;
}

interface QuestionIdParam {
  questionId: string;
}

export class QaController {
  constructor(private readonly qaService: IQaService) {}

  getEventQuestions = async (
    request: FastifyRequest<{ Params: EventIdParam; Querystring: ListQuestionsQueryDTO }>,
    reply: FastifyReply,
  ) => {
    const list = await this.qaService.getQuestionsByEvent(request.params.id, request.actor, {
      includeHidden: request.query?.includeHidden === true,
    });
    return reply.status(200).send(list);
  };

  askQuestion = async (
    request: FastifyRequest<{ Params: EventIdParam; Body: AskQuestionRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const result = await this.qaService.askQuestion(
      request.params.id,
      actor.id,
      actor.fullName ?? 'Estudiante',
      request.body.question,
    );
    return reply.status(201).send(result);
  };

  answerQuestion = async (
    request: FastifyRequest<{ Params: QuestionIdParam; Body: AnswerQuestionRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const result = await this.qaService.answerQuestion(
      request.params.questionId,
      request.body.answer,
      actor.id,
    );
    return reply.status(200).send(result);
  };

  editAnswer = async (
    request: FastifyRequest<{ Params: QuestionIdParam; Body: AnswerQuestionRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const result = await this.qaService.editAnswer(
      request.params.questionId,
      request.body.answer,
      actor.id,
    );
    return reply.status(200).send(result);
  };

  setQuestionVisibility = async (
    request: FastifyRequest<{ Params: QuestionIdParam; Body: SetQuestionVisibilityRequestDTO }>,
    reply: FastifyReply,
  ) => {
    const actor = currentActor(request);
    const result = await this.qaService.setQuestionVisibility(
      request.params.questionId,
      request.body,
      actor,
      request.ip,
    );
    return reply.status(200).send(result);
  };
}

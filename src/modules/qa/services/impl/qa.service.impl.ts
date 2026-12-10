import {
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../../shared/errors/app.exception';
import type { EventQuestionResponseDTO } from '../../models/dto/qa.dto';
import type { IQaRepository, QaQuestionRecord } from '../../repositories/qa.repository';
import type { IQaService, QaViewer } from '../qa.service';

export class QaServiceImpl implements IQaService {
  constructor(
    private readonly qaRepository: IQaRepository,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async getQuestionsByEvent(
    eventId: string,
    viewer?: QaViewer | null,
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

    const rows = await this.qaRepository.findPublicQuestionsByEvent(eventId);
    return rows.map((row) => this.toResponseDto(row));
  }

  async askQuestion(
    eventId: string,
    userId: string,
    authorName: string,
    question: string,
  ): Promise<EventQuestionResponseDTO> {
    const event = await this.qaRepository.findEventSummaryById(eventId);

    if (!event || event.status !== 'PUBLICADO') {
      throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
    }

    const row = await this.qaRepository.createQuestion({
      eventId,
      userId,
      authorName,
      question: question.trim(),
      isPublic: true,
    });

    return this.toResponseDto(row);
  }

  async answerQuestion(
    questionId: string,
    answer: string,
    responderUserId: string,
  ): Promise<EventQuestionResponseDTO> {
    const q = await this.qaRepository.findQuestionWithEventById(questionId);

    if (!q || !q.isPublic) {
      throw new ResourceNotFoundException(`Pregunta con ID '${questionId}' no encontrada.`);
    }

    // MC-QA-RF-02A / CI-05 / D-51: exclusively the event organizer may answer Q&A.
    if (q.event.organizerId !== responderUserId) {
      throw new ForbiddenException('Solo el organizador de la actividad puede responder preguntas logísticas.');
    }

    if (q.event.status === 'CANCELADO' || q.event.status === 'ARCHIVADO') {
      throw new ConflictException('No se pueden responder preguntas de una actividad cancelada o archivada.');
    }

    const updated = await this.qaRepository.answerQuestion({
      questionId,
      answer: answer.trim(),
      answeredBy: responderUserId,
      answeredAt: this.clock(),
    });

    return this.toResponseDto(updated);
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
      isPublic: row.isPublic,
      createdAt: row.createdAt.toISOString(),
    };
  }
}

export type { QaViewer };

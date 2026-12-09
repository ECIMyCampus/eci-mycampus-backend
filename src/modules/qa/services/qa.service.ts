import type { PrismaClient } from '@prisma/client';
import {
  ConflictException,
  ForbiddenException,
  ResourceNotFoundException,
} from '../../../shared/errors/app.exception';
import type { Actor } from '../../../shared/security/identity';
import type { EventQuestionResponseDTO } from '../models/dto/qa.dto';

export type QaViewer = Pick<Actor, 'id' | 'permissions'>;

export interface IQaService {
  getQuestionsByEvent(eventId: string, viewer?: QaViewer | null): Promise<EventQuestionResponseDTO[]>;
  askQuestion(eventId: string, userId: string, authorName: string, question: string): Promise<EventQuestionResponseDTO>;
  answerQuestion(questionId: string, answer: string, responderUserId: string): Promise<EventQuestionResponseDTO>;
}

export class QaServiceImpl implements IQaService {
  constructor(private readonly prisma: PrismaClient) {}

  async getQuestionsByEvent(
    eventId: string,
    viewer?: QaViewer | null,
  ): Promise<EventQuestionResponseDTO[]> {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, status: true, organizerId: true },
    });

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

    const rows = await this.prisma.eventQuestion.findMany({
      where: { eventId, isPublic: true },
      orderBy: { createdAt: 'desc' },
    });

    return rows.map((r) => ({
      id: r.id,
      eventId: r.eventId,
      userId: r.userId,
      authorName: r.authorName,
      question: r.question,
      answer: r.answer,
      answeredBy: r.answeredBy,
      answeredAt: r.answeredAt?.toISOString() ?? null,
      isPublic: r.isPublic,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async askQuestion(
    eventId: string,
    userId: string,
    authorName: string,
    question: string,
  ): Promise<EventQuestionResponseDTO> {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, status: true },
    });

    if (!event || event.status !== 'PUBLICADO') {
      throw new ResourceNotFoundException(`Evento con ID '${eventId}' no encontrado.`);
    }

    const row = await this.prisma.eventQuestion.create({
      data: {
        eventId,
        userId,
        authorName,
        question: question.trim(),
        isPublic: true,
      },
    });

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

  async answerQuestion(
    questionId: string,
    answer: string,
    responderUserId: string,
  ): Promise<EventQuestionResponseDTO> {
    const q = await this.prisma.eventQuestion.findUnique({
      where: { id: questionId },
      include: { event: { select: { organizerId: true, status: true } } },
    });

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

    const updated = await this.prisma.eventQuestion.update({
      where: { id: questionId },
      data: {
        answer: answer.trim(),
        answeredBy: responderUserId,
        answeredAt: new Date(),
      },
    });

    return {
      id: updated.id,
      eventId: updated.eventId,
      userId: updated.userId,
      authorName: updated.authorName,
      question: updated.question,
      answer: updated.answer,
      answeredBy: updated.answeredBy,
      answeredAt: updated.answeredAt?.toISOString() ?? null,
      isPublic: updated.isPublic,
      createdAt: updated.createdAt.toISOString(),
    };
  }
}

import { z } from 'zod';

export const AskQuestionRequestSchema = z.object({
  question: z.string().trim().min(5).max(500),
});

export type AskQuestionRequestDTO = z.infer<typeof AskQuestionRequestSchema>;

export const AnswerQuestionRequestSchema = z.object({
  answer: z.string().trim().min(2).max(1000),
});

export type AnswerQuestionRequestDTO = z.infer<typeof AnswerQuestionRequestSchema>;

export const EventQuestionResponseSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  userId: z.string(),
  authorName: z.string(),
  question: z.string(),
  answer: z.string().nullable(),
  answeredBy: z.string().nullable(),
  answeredAt: z.string().nullable(),
  isPublic: z.boolean(),
  createdAt: z.string(),
});

export type EventQuestionResponseDTO = z.infer<typeof EventQuestionResponseSchema>;

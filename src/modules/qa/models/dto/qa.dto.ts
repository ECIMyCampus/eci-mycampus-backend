import { z } from 'zod';

const HTML_TAG_RE = /<\/?[a-z!/][^>]*>/i;

const noHtmlText = (min: number, max: number, label: string) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .refine((value) => !HTML_TAG_RE.test(value), {
      message: `No se permiten etiquetas HTML en ${label}.`,
    });

export const AskQuestionRequestSchema = z.object({
  question: noHtmlText(5, 500, 'la pregunta'),
});

export type AskQuestionRequestDTO = z.infer<typeof AskQuestionRequestSchema>;

export const AnswerQuestionRequestSchema = z.object({
  answer: noHtmlText(2, 1000, 'la respuesta'),
});

export type AnswerQuestionRequestDTO = z.infer<typeof AnswerQuestionRequestSchema>;

export const ListQuestionsQuerySchema = z.object({
  includeHidden: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});

export type ListQuestionsQueryDTO = z.infer<typeof ListQuestionsQuerySchema>;

export const SetQuestionVisibilityRequestSchema = z
  .object({
    hidden: z.boolean(),
    reason: z.string().trim().min(5).max(300).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.hidden && (!data.reason || data.reason.length < 5)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reason'],
        message: 'Indica brevemente por qué ocultas la pregunta.',
      });
    }
  });

export type SetQuestionVisibilityRequestDTO = z.infer<typeof SetQuestionVisibilityRequestSchema>;

export const EventQuestionResponseSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  userId: z.string(),
  authorName: z.string(),
  question: z.string(),
  answer: z.string().nullable(),
  answeredBy: z.string().nullable(),
  answeredAt: z.string().nullable(),
  isEdited: z.boolean(),
  answerUpdatedAt: z.string().nullable(),
  isPublic: z.boolean(),
  isHidden: z.boolean(),
  moderationReason: z.string().nullable(),
  moderatedAt: z.string().nullable(),
  createdAt: z.string(),
});

export type EventQuestionResponseDTO = z.infer<typeof EventQuestionResponseSchema>;

export const QuestionVisibilityResponseSchema = z.object({
  questionId: z.string(),
  isHidden: z.boolean(),
  moderationReason: z.string().nullable(),
  moderatedAt: z.string().nullable(),
});

export type QuestionVisibilityResponseDTO = z.infer<typeof QuestionVisibilityResponseSchema>;

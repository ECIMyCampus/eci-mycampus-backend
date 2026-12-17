import { z } from 'zod';

export const PendingProposalsQuerySchema = z.object({
  urgency: z.enum(['ALTA', 'NORMAL']).optional(),
  category: z.string().optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

export const ApproveProposalRequestSchema = z.object({}).strict();

export const RejectProposalRequestSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(10, 'El motivo de rechazo institucional debe tener al menos 10 caracteres')
      .max(500),
  })
  .strict();

export const ReportsQuerySchema = z.object({
  status: z.enum(['RECIBIDO', 'EN_REVISION', 'RESUELTO', 'DESESTIMADO']).optional(),
  eventId: z.string().optional(),
});

export const ResolveReportRequestSchema = z
  .object({
    action: z.enum(['DESESTIMAR', 'DAR_DE_BAJA_EVENTO']),
    resolutionNotes: z
      .string()
      .trim()
      .min(10, 'Las notas de resolución y fundamentación deben tener al menos 10 caracteres')
      .max(1000),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.action === 'DAR_DE_BAJA_EVENTO' && data.resolutionNotes.length > 500) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resolutionNotes'],
        message: 'Las notas de resolución para dar de baja un evento no pueden superar los 500 caracteres.',
      });
    }
  });

export const EventIdParamSchema = z.object({
  id: z.string().uuid('Identificador de evento inválido.'),
});

export const SetEventFeaturedRequestSchema = z
  .object({
    featured: z.boolean({ error: 'El campo featured es obligatorio y debe ser booleano.' }),
  })
  .strict();

export type PendingProposalsQueryDTO = z.infer<typeof PendingProposalsQuerySchema>;
export type ApproveProposalRequestDTO = z.infer<typeof ApproveProposalRequestSchema>;
export type RejectProposalRequestDTO = z.infer<typeof RejectProposalRequestSchema>;
export type ReportsQueryDTO = z.infer<typeof ReportsQuerySchema>;
export type ResolveReportRequestDTO = z.infer<typeof ResolveReportRequestSchema>;
export type EventIdParamDTO = z.infer<typeof EventIdParamSchema>;
export type SetEventFeaturedRequestDTO = z.infer<typeof SetEventFeaturedRequestSchema>;

import { z } from 'zod';

export const ModerationProposalResponseSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  category: z.string(),
  organizerId: z.string(),
  organizerName: z.string(),
  buildingId: z.string(),
  specificLocation: z.string(),
  startTime: z.string(),
  endTime: z.string(),
  status: z.string(),
  createdAt: z.string(),
  urgency: z.enum(['ALTA', 'NORMAL']),
});

export const ModerationReportResponseSchema = z.object({
  id: z.string(),
  eventId: z.string(),
  eventTitle: z.string().optional(),
  reporterUserId: z.string(),
  reason: z.string(),
  description: z.string().nullable(),
  status: z.string(),
  reviewedBy: z.string().nullable().optional(),
  reviewedAt: z.string().nullable().optional(),
  resolutionNotes: z.string().nullable().optional(),
  createdAt: z.string(),
});

export const ModerationSummaryResponseSchema = z.object({
  pendingProposalsCount: z.number().int(),
  openReportsCount: z.number().int(),
});

export type ModerationProposalResponseDTO = z.infer<typeof ModerationProposalResponseSchema>;
export type ModerationReportResponseDTO = z.infer<typeof ModerationReportResponseSchema>;
export type ModerationSummaryResponseDTO = z.infer<typeof ModerationSummaryResponseSchema>;

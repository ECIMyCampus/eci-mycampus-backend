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

export const SetEventFeaturedResponseSchema = z.object({
  id: z.string(),
  isFeatured: z.boolean(),
  featured: z.boolean(),
  status: z.string(),
  updatedAt: z.string(),
  message: z.string(),
});

export type ModerationProposalResponseDTO = z.infer<typeof ModerationProposalResponseSchema>;
export type ModerationReportResponseDTO = z.infer<typeof ModerationReportResponseSchema>;
export type ModerationSummaryResponseDTO = z.infer<typeof ModerationSummaryResponseSchema>;
export type SetEventFeaturedResponseDTO = z.infer<typeof SetEventFeaturedResponseSchema>;

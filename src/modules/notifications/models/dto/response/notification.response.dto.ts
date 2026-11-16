import { z } from 'zod';

export const InAppNotificationSchema = z.object({
  id: z.string().uuid(),
  userId: z.string(),
  title: z.string(),
  message: z.string(),
  type: z.string(),
  isRead: z.boolean(),
  readAt: z.string().nullable(),
  linkUrl: z.string().nullable(),
  createdAt: z.string(),
});

export type InAppNotificationDTO = z.infer<typeof InAppNotificationSchema>;

export const NotificationSummaryResponseSchema = z.object({
  unreadCount: z.number(),
  notifications: z.array(InAppNotificationSchema),
});

export type NotificationSummaryResponseDTO = z.infer<typeof NotificationSummaryResponseSchema>;

import type { NotificationSummaryResponseDTO } from '../models/dto/response/notification.response.dto';

export interface EnqueueNotificationParams {
  userId: string;
  email?: string;
  title: string;
  message: string;
  type?: string;
  linkUrl?: string;
}

export interface INotificationsService {
  getUserNotifications(userId: string): Promise<NotificationSummaryResponseDTO>;
  markAsRead(notificationId: string, userId: string): Promise<void>;
  markAllAsRead(userId: string): Promise<{ updatedCount: number }>;
  enqueueNotification(params: EnqueueNotificationParams): Promise<void>;
}

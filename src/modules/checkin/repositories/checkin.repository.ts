export interface CheckinEventDetails {
  id: string;
  title: string;
  organizerId: string;
  status: string;
  startTime: Date;
  endTime: Date;
  originalEndTime: Date;
}

export interface CheckinRegistrationWithEvent {
  id: string;
  eventId: string;
  userId: string;
  status: string;
  event: CheckinEventDetails;
}

export interface MarkCheckinAttendanceParams {
  registrationId: string;
  eventId: string;
  actorId: string;
  previousStatus: string;
  ipAddress: string;
}

export interface ICheckinRepository {
  findRegistrationWithEventById(registrationId: string): Promise<CheckinRegistrationWithEvent | null>;
  markAttendanceWithAudit(params: MarkCheckinAttendanceParams): Promise<boolean>;
  findAttendeeFullName(userId: string): Promise<string | null>;
}

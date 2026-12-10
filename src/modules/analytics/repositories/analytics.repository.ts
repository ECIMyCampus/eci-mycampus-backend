export interface AnalyticsPublishedEventRecord {
  id: string;
  category: string;
  facultyId: string | null;
  maxCapacity: number | null;
  availableCapacity: number | null;
}

export interface AnalyticsRegistrationRecord {
  id: string;
  eventId: string;
  status: string;
}

export interface AnalyticsFacultyRecord {
  id: string;
  name: string;
}

export interface AnalyticsDashboardData {
  publishedEvents: AnalyticsPublishedEventRecord[];
  registrations: AnalyticsRegistrationRecord[];
  faculties: AnalyticsFacultyRecord[];
}

export interface IAnalyticsRepository {
  getDashboardData(): Promise<AnalyticsDashboardData>;
}

export interface AnalyticsDateRange {
  from?: Date;
  to?: Date;
}

export interface AnalyticsCategoryCount {
  category: string;
  count: number;
}

export interface AnalyticsFacultyAttendance {
  facultyId: string;
  facultyName: string;
  totalRegistrations: number;
  totalCheckedIn: number;
}

export interface AnalyticsDashboardAggregates {
  totalPublishedEvents: number;
  totalRegistrations: number;
  totalAttendeesCheckedIn: number;
  averageCapacityOccupancy: number;
  eventsByCategory: AnalyticsCategoryCount[];
  attendanceByFaculty: AnalyticsFacultyAttendance[];
}

export interface IAnalyticsRepository {
  getDashboardAggregates(range?: AnalyticsDateRange): Promise<AnalyticsDashboardAggregates>;
}

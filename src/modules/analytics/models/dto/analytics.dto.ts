import { z } from 'zod';
import { dateFilter } from '../../../../shared/utils/date-filter';

export const ANALYTICS_MAX_RANGE_DAYS = 365;
export const ANALYTICS_MAX_RANGE_MS = ANALYTICS_MAX_RANGE_DAYS * 24 * 60 * 60 * 1000;

export const AnalyticsDashboardQuerySchema = z.object({
  tenantId: z.string().optional(),
  /** Inclusive lower bound interpreted in `America/Bogota` when supplied as `YYYY-MM-DD`. */
  from: dateFilter('start'),
  /** Inclusive upper bound interpreted in `America/Bogota` when supplied as `YYYY-MM-DD`. */
  to: dateFilter('end'),
});

export type AnalyticsDashboardQueryDTO = z.infer<typeof AnalyticsDashboardQuerySchema>;

export const CategoryMetricSchema = z.object({
  category: z.string(),
  count: z.number(),
});

export const FacultyAttendanceMetricSchema = z.object({
  facultyId: z.string(),
  facultyName: z.string(),
  totalRegistrations: z.number(),
  totalCheckedIn: z.number(),
});

export const AnalyticsOverviewResponseSchema = z.object({
  tenantId: z.string(),
  totalPublishedEvents: z.number(),
  totalRegistrations: z.number(),
  totalAttendeesCheckedIn: z.number(),
  globalAttendanceRate: z.number(),
  averageCapacityOccupancy: z.number(),
  eventsByCategory: z.array(CategoryMetricSchema),
  attendanceByFaculty: z.array(FacultyAttendanceMetricSchema),
});

export type AnalyticsOverviewResponseDTO = z.infer<typeof AnalyticsOverviewResponseSchema>;

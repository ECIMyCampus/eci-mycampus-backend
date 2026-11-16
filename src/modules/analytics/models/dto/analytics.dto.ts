import { z } from 'zod';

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

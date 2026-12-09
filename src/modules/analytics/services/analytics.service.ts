import type { PrismaClient } from '@prisma/client';
import { assertHasCapability, type AuthorizedActor } from '../../../shared/security/identity';
import type { AnalyticsOverviewResponseDTO } from '../models/dto/analytics.dto';

export type AnalyticsActor = AuthorizedActor;

export interface IAnalyticsService {
  getAggregatedDashboard(tenantId: string, actor: AnalyticsActor): Promise<AnalyticsOverviewResponseDTO>;
}

export class AnalyticsServiceImpl implements IAnalyticsService {
  constructor(private readonly prisma: PrismaClient) {}

  async getAggregatedDashboard(tenantId: string, actor: AnalyticsActor): Promise<AnalyticsOverviewResponseDTO> {
    assertHasCapability(actor, 'No tienes permiso para ver la analítica.', 'APROBADOR', 'ADMINISTRADOR');
    const resolvedTenantId = tenantId?.trim() || 'ECI';
    const [publishedEvents, allRegistrations, faculties] = await Promise.all([
      this.prisma.event.findMany({
        where: { status: 'PUBLICADO' },
        select: {
          id: true,
          category: true,
          facultyId: true,
          maxCapacity: true,
          availableCapacity: true,
        },
      }),
      this.prisma.eventRegistration.findMany({
        select: {
          id: true,
          eventId: true,
          status: true,
        },
      }),
      this.prisma.faculty.findMany({
        select: { id: true, name: true },
      }),
    ]);

    const totalPublishedEvents = publishedEvents.length;
    const totalRegistrations = allRegistrations.length;
    const totalAttendeesCheckedIn = allRegistrations.filter((r) => r.status === 'ASISTIO').length;

    // Tasa global de asistencia efectiva (Checked In vs Registrations)
    const globalAttendanceRate =
      totalRegistrations > 0
        ? parseFloat(((totalAttendeesCheckedIn / totalRegistrations) * 100).toFixed(1))
        : 0;

    // Promedio de ocupación de cupos en eventos con capacidad limitada
    const limitedEvents = publishedEvents.filter(
      (e) => e.maxCapacity !== null && e.availableCapacity !== null && e.maxCapacity > 0,
    );
    let averageCapacityOccupancy = 0;
    if (limitedEvents.length > 0) {
      const sumOccupancy = limitedEvents.reduce((acc, e) => {
        const occupied = e.maxCapacity! - e.availableCapacity!;
        const rate = (occupied / e.maxCapacity!) * 100;
        return acc + rate;
      }, 0);
      averageCapacityOccupancy = parseFloat((sumOccupancy / limitedEvents.length).toFixed(1));
    }

    // Agrupación por categoría
    const categoryCountMap = new Map<string, number>();
    for (const e of publishedEvents) {
      const current = categoryCountMap.get(e.category) ?? 0;
      categoryCountMap.set(e.category, current + 1);
    }
    const eventsByCategory = Array.from(categoryCountMap.entries()).map(([category, count]) => ({
      category,
      count,
    }));

    // Métricas de asistencia por facultad
    const eventFacultyMap = new Map<string, string | null>();
    for (const e of publishedEvents) {
      eventFacultyMap.set(e.id, e.facultyId);
    }

    const facultyStatsMap = new Map<string, { totalRegistrations: number; totalCheckedIn: number }>();
    for (const f of faculties) {
      facultyStatsMap.set(f.id, { totalRegistrations: 0, totalCheckedIn: 0 });
    }

    for (const reg of allRegistrations) {
      const facultyId = eventFacultyMap.get(reg.eventId);
      if (facultyId && facultyStatsMap.has(facultyId)) {
        const stat = facultyStatsMap.get(facultyId)!;
        stat.totalRegistrations++;
        if (reg.status === 'ASISTIO') {
          stat.totalCheckedIn++;
        }
      }
    }

    const attendanceByFaculty = faculties.map((f) => {
      const stat = facultyStatsMap.get(f.id) ?? { totalRegistrations: 0, totalCheckedIn: 0 };
      return {
        facultyId: f.id,
        facultyName: f.name,
        totalRegistrations: stat.totalRegistrations,
        totalCheckedIn: stat.totalCheckedIn,
      };
    });

    return {
      tenantId: resolvedTenantId,
      totalPublishedEvents,
      totalRegistrations,
      totalAttendeesCheckedIn,
      globalAttendanceRate,
      averageCapacityOccupancy,
      eventsByCategory,
      attendanceByFaculty,
    };
  }
}

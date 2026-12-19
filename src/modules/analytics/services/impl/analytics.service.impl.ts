import { BadRequestException } from '../../../../shared/errors/app.exception';
import { assertHasCapability, type AuthorizedActor } from '../../../../shared/security/identity';
import { bogotaDayBounds } from '../../../../shared/utils/date-filter';
import {
  ANALYTICS_MAX_RANGE_DAYS,
  ANALYTICS_MAX_RANGE_MS,
  type AnalyticsOverviewResponseDTO,
} from '../../models/dto/analytics.dto';
import type { AnalyticsDateRange, IAnalyticsRepository } from '../../repositories/analytics.repository';
import type { AnalyticsActor, AnalyticsDateRangeInput, IAnalyticsService } from '../analytics.service';

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseDateBoundary(value: string, boundary: 'start' | 'end'): Date {
  const normalized = DATE_ONLY_PATTERN.test(value.trim())
    ? `${value.trim()}T${boundary === 'start' ? '00:00:00.000' : '23:59:59.999'}-05:00`
    : value.trim();
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(
      'El rango de fechas de analítica contiene un valor inválido.',
      'INVALID_DATE_RANGE',
    );
  }
  return parsed;
}

/**
 * Resolves and validates optional analytics `from`/`to` bounds in `America/Bogota`,
 * enforcing a maximum inclusive interval of 365 days (T6.2 / BE-OBS-01).
 */
export function resolveAnalyticsDateRange(input?: AnalyticsDateRangeInput): AnalyticsDateRange | undefined {
  const rawFrom = input?.from?.trim();
  const rawTo = input?.to?.trim();
  if (!rawFrom && !rawTo) {
    return undefined;
  }

  let from: Date;
  let to: Date;

  if (rawFrom && rawTo) {
    from = parseDateBoundary(rawFrom, 'start');
    to = parseDateBoundary(rawTo, 'end');
  } else if (rawFrom) {
    from = parseDateBoundary(rawFrom, 'start');
    to = bogotaDayBounds(new Date(from.getTime() + (ANALYTICS_MAX_RANGE_DAYS - 1) * 24 * 60 * 60 * 1000)).end;
  } else {
    to = parseDateBoundary(rawTo!, 'end');
    from = bogotaDayBounds(new Date(to.getTime() - (ANALYTICS_MAX_RANGE_DAYS - 1) * 24 * 60 * 60 * 1000)).start;
  }

  if (from.getTime() > to.getTime()) {
    throw new BadRequestException(
      'La fecha inicial (from) no puede ser posterior a la fecha final (to).',
      'INVALID_DATE_RANGE',
    );
  }

  if (to.getTime() - from.getTime() > ANALYTICS_MAX_RANGE_MS) {
    throw new BadRequestException(
      `El intervalo de analítica no puede exceder ${ANALYTICS_MAX_RANGE_DAYS} días.`,
      'INVALID_DATE_RANGE',
    );
  }

  return { from, to };
}

export class AnalyticsServiceImpl implements IAnalyticsService {
  constructor(private readonly analyticsRepository: IAnalyticsRepository) {}

  async getAggregatedDashboard(
    tenantId: string,
    actor: AnalyticsActor,
    dateRange?: AnalyticsDateRangeInput,
  ): Promise<AnalyticsOverviewResponseDTO> {
    assertHasCapability(actor, 'No tienes permiso para ver la analítica.', 'APROBADOR', 'ADMINISTRADOR');
    const resolvedTenantId = tenantId?.trim() || 'ECI';
    const resolvedRange = resolveAnalyticsDateRange(dateRange);
    const aggregates = await this.analyticsRepository.getDashboardAggregates(resolvedRange);

    const globalAttendanceRate =
      aggregates.totalRegistrations > 0
        ? parseFloat(((aggregates.totalAttendeesCheckedIn / aggregates.totalRegistrations) * 100).toFixed(1))
        : 0;

    return {
      tenantId: resolvedTenantId,
      totalPublishedEvents: aggregates.totalPublishedEvents,
      totalRegistrations: aggregates.totalRegistrations,
      totalAttendeesCheckedIn: aggregates.totalAttendeesCheckedIn,
      globalAttendanceRate,
      averageCapacityOccupancy: aggregates.averageCapacityOccupancy,
      eventsByCategory: aggregates.eventsByCategory,
      attendanceByFaculty: aggregates.attendanceByFaculty,
    };
  }
}

export type { AnalyticsActor, AuthorizedActor };

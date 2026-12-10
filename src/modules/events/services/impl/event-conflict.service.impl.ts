import { BusinessRuleException } from '../../../../shared/errors/app.exception';
import type { IEventRepository } from '../../repositories/event.repository';
import type { ConflictCheckParams, IEventConflictService } from '../event-conflict.service';
import type { Event } from '../../models/domain/event';

export class EventConflictServiceImpl implements IEventConflictService {
  constructor(private readonly eventRepository: IEventRepository) {}

  async checkConflict(params: ConflictCheckParams): Promise<{ hasConflict: boolean; conflictingEvent?: Event }> {
    const normalizedLocation = params.specificLocation.trim();
    const overlapping = await this.eventRepository.findOverlappingEvents(
      params.buildingId,
      normalizedLocation,
      params.startTime,
      params.endTime,
      params.excludeEventId,
    );

    if (overlapping.length > 0) {
      return { hasConflict: true, conflictingEvent: overlapping[0] };
    }

    return { hasConflict: false };
  }

  async assertNoConflict(params: ConflictCheckParams): Promise<void> {
    const result = await this.checkConflict(params);
    if (result.hasConflict && result.conflictingEvent) {
      throw new BusinessRuleException(
        `Conflicto de espacio físico (RN-021): El evento '${result.conflictingEvent.title}' ya está programado en '${params.specificLocation}' entre ${result.conflictingEvent.startTime.toISOString()} y ${result.conflictingEvent.endTime.toISOString()}.`,
      );
    }
  }
}

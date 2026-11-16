import type { Event } from '../models/domain/event';

export interface ConflictCheckParams {
  buildingId: string;
  specificLocation: string;
  startTime: Date;
  endTime: Date;
  excludeEventId?: string;
}

export interface IEventConflictService {
  checkConflict(params: ConflictCheckParams): Promise<{ hasConflict: boolean; conflictingEvent?: Event }>;
  assertNoConflict(params: ConflictCheckParams): Promise<void>;
}

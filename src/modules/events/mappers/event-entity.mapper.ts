import { Prisma } from '@prisma/client';
import type {
  Event as EventEntity,
  EventRegistration as RegistrationEntity,
  EventReport as ReportEntity,
} from '@prisma/client';
import { Event } from '../models/domain/event';
import type { EventReportReason } from '../models/domain/enums';
import type { EventReport, Registration } from '../models/domain/types';

/**
 * Persistence mapper (Domain <-> Prisma Entity).
 * Single boundary that knows both the domain entity and Prisma entity types.
 */
export class EventEntityMapper {
  toDomain(entity: EventEntity): Event {
    return new Event({
      id: entity.id,
      title: entity.title,
      description: entity.description,
      category: entity.category,
      facultyId: entity.facultyId,
      organizerId: entity.organizerId,
      organizerName: entity.organizerName,
      buildingId: entity.buildingId,
      specificLocation: entity.specificLocation,
      startTime: entity.startTime,
      endTime: entity.endTime,
      originalEndTime: entity.originalEndTime,
      status: entity.status,
      accessType: entity.accessType,
      price: entity.price.toFixed(2),
      isPublic: entity.isPublic,
      requiresRegistration: entity.requiresRegistration,
      maxCapacity: entity.maxCapacity,
      availableCapacity: entity.availableCapacity,
      imageUrl: entity.imageUrl,
      tags: entity.tags,
      modality: entity.modality,
      paymentInstructions: entity.paymentInstructions,
      isFeatured: entity.isFeatured,
      stateVersion: entity.stateVersion,
      pendingRescheduleNotice: entity.pendingRescheduleNotice,
      rejectionReason: entity.rejectionReason,
      cancellationReason: entity.cancellationReason,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    });
  }

  toCreateData(event: Event): Prisma.EventUncheckedCreateInput {
    return {
      title: event.title,
      description: event.description,
      category: event.category,
      facultyId: event.facultyId,
      organizerId: event.organizerId,
      organizerName: event.organizerName,
      buildingId: event.buildingId,
      specificLocation: event.specificLocation,
      startTime: event.startTime,
      endTime: event.endTime,
      originalEndTime: event.originalEndTime,
      status: event.status,
      accessType: event.accessType,
      price: new Prisma.Decimal(event.price),
      isPublic: event.isPublic,
      requiresRegistration: event.requiresRegistration,
      maxCapacity: event.maxCapacity,
      availableCapacity: event.availableCapacity,
      imageUrl: event.imageUrl,
      isFeatured: event.isFeatured,
      tags: event.tags,
      modality: event.modality,
      paymentInstructions: event.paymentInstructions,
      rejectionReason: event.rejectionReason,
      cancellationReason: event.cancellationReason,
    };
  }

  /** Maps mutable fields for general event updates. */
  toUpdateData(event: Event, includeCapacity = true): Prisma.EventUncheckedUpdateInput {
    return {
      title: event.title,
      description: event.description,
      category: event.category,
      facultyId: event.facultyId,
      buildingId: event.buildingId,
      specificLocation: event.specificLocation,
      startTime: event.startTime,
      endTime: event.endTime,
      accessType: event.accessType,
      price: new Prisma.Decimal(event.price),
      isPublic: event.isPublic,
      requiresRegistration: event.requiresRegistration,
      ...(includeCapacity
        ? {
            maxCapacity: event.maxCapacity,
            availableCapacity: event.availableCapacity,
          }
        : {}),
      imageUrl: event.imageUrl,
      isFeatured: event.isFeatured,
      tags: event.tags,
      modality: event.modality,
      paymentInstructions: event.paymentInstructions,
      status: event.status,
      rejectionReason: event.rejectionReason,
      cancellationReason: event.cancellationReason,
    };
  }

  /** Maps only the fields allowed to change upon a status transition. */
  toStatusUpdateData(event: Event): Prisma.EventUpdateInput {
    return {
      status: event.status,
      ...(event.status === 'CANCELADO' || event.status === 'ARCHIVADO' ? { isFeatured: false } : {}),
      rejectionReason: event.rejectionReason,
      cancellationReason: event.cancellationReason,
    };
  }

  toRegistrationDomain(entity: RegistrationEntity): Registration {
    return {
      id: entity.id,
      eventId: entity.eventId,
      userId: entity.userId,
      status: entity.status,
      registeredAt: entity.registeredAt,
      cancelledAt: entity.cancelledAt,
    };
  }

  toReportDomain(entity: ReportEntity): EventReport {
    return {
      id: entity.id,
      eventId: entity.eventId,
      reporterUserId: entity.reporterUserId,
      reason: entity.reason as EventReportReason,
      description: entity.description,
      status: entity.status,
      createdAt: entity.createdAt,
    };
  }
}

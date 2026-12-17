import { BadRequestException, BusinessRuleException, ConflictException } from '../../../../shared/errors/app.exception';
import type { AccessType, EventCategory, EventStatus, TemporalStatus } from './enums';
import { EventStateFactory } from './state/event-state.factory';

export { ARCHIVE_AFTER_END_MS } from './state/event-state';
export const MAX_EVENT_EXTENSION_MS = 2 * 60 * 60 * 1000;
const MAX_TITLE_LENGTH = 150;

export type EventModality = 'PRESENCIAL' | 'VIRTUAL' | 'HIBRIDO';

export interface EventProps {
  id?: string;
  title: string;
  description: string;
  category: EventCategory;
  facultyId: string | null;
  organizerId: string;
  organizerName: string;
  buildingId: string;
  specificLocation: string;
  startTime: Date;
  endTime: Date;
  originalEndTime?: Date;
  status?: EventStatus;
  accessType: AccessType;
  /** Precio como decimal en string (ej. "12500.00") para no perder precisión con `number`. */
  price: string;
  isPublic: boolean;
  requiresRegistration: boolean;
  maxCapacity: number | null;
  availableCapacity?: number | null;
  imageUrl: string | null;
  tags?: string[];
  modality?: EventModality | string;
  paymentInstructions?: string | null;
  isFeatured?: boolean;
  stateVersion?: number;
  pendingRescheduleNotice?: boolean;
  rejectionReason?: string | null;
  cancellationReason?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * Entidad rica de dominio. No importa nada de Fastify, Prisma ni Zod.
 * Las transiciones de estado se delegan en el objeto State correspondiente.
 */
export class Event {
  readonly id?: string;
  private _title: string;
  private _description: string;
  private _category: EventCategory;
  private _facultyId: string | null;
  readonly organizerId: string;
  readonly organizerName: string;
  private _buildingId: string;
  private _specificLocation: string;
  private _startTime: Date;
  private _endTime: Date;
  readonly originalEndTime: Date;
  private _accessType: AccessType;
  private _price: string;
  private _isPublic: boolean;
  private _requiresRegistration: boolean;
  private _maxCapacity: number | null;
  private _availableCapacity: number | null;
  private _imageUrl: string | null;
  private _tags: string[];
  private _modality: EventModality | string;
  private _paymentInstructions: string | null;
  private _isFeatured: boolean;
  readonly createdAt?: Date;
  readonly updatedAt?: Date;

  private _status: EventStatus;
  private _rejectionReason: string | null;
  private _cancellationReason: string | null;
  readonly stateVersion: number;
  readonly pendingRescheduleNotice: boolean;

  constructor(props: EventProps) {
    this.id = props.id;
    this._title = props.title;
    this._description = props.description;
    this._category = props.category;
    this._facultyId = props.facultyId;
    this.organizerId = props.organizerId;
    this.organizerName = props.organizerName;
    this._buildingId = props.buildingId;
    this._specificLocation = props.specificLocation;
    this._startTime = props.startTime;
    this._endTime = props.endTime;
    this.originalEndTime = props.originalEndTime ?? props.endTime;
    this._accessType = props.accessType;
    this._price = props.price;
    this._isPublic = props.isPublic;
    this._requiresRegistration = props.requiresRegistration;
    this._maxCapacity = props.maxCapacity;
    this._availableCapacity =
      props.availableCapacity !== undefined ? props.availableCapacity : props.maxCapacity;
    this._imageUrl = props.imageUrl;
    this._tags = props.tags ? [...props.tags] : [];
    this._modality = props.modality ?? 'PRESENCIAL';
    this._paymentInstructions = props.paymentInstructions ?? null;
    this._isFeatured = props.isFeatured ?? false;
    this.createdAt = props.createdAt;
    this.updatedAt = props.updatedAt;
    this._status = props.status ?? 'BORRADOR';
    this._rejectionReason = props.rejectionReason ?? null;
    this._cancellationReason = props.cancellationReason ?? null;
    this.stateVersion = props.stateVersion ?? 0;
    this.pendingRescheduleNotice = props.pendingRescheduleNotice ?? false;
  }

  get title(): string { return this._title; }
  get description(): string { return this._description; }
  get category(): EventCategory { return this._category; }
  get facultyId(): string | null { return this._facultyId; }
  get buildingId(): string { return this._buildingId; }
  get specificLocation(): string { return this._specificLocation; }
  get startTime(): Date { return this._startTime; }
  get endTime(): Date { return this._endTime; }
  get accessType(): AccessType { return this._accessType; }
  get price(): string { return this._price; }
  get isPublic(): boolean { return this._isPublic; }
  get requiresRegistration(): boolean { return this._requiresRegistration; }
  get maxCapacity(): number | null { return this._maxCapacity; }
  get availableCapacity(): number | null { return this._availableCapacity; }
  get imageUrl(): string | null { return this._imageUrl; }
  get tags(): string[] { return [...this._tags]; }
  get modality(): EventModality | string { return this._modality; }
  get paymentInstructions(): string | null { return this._paymentInstructions; }
  get isFeatured(): boolean { return this._isFeatured; }
  get status(): EventStatus { return this._status; }
  get rejectionReason(): string | null { return this._rejectionReason; }
  get cancellationReason(): string | null { return this._cancellationReason; }

  setFeatured(featured: boolean): void {
    this._isFeatured = featured;
  }

  // ---- Transiciones (delegadas al patrón State) ----

  submit(isAuthorizedOrganizer: boolean): void {
    this.state().submit(this, isAuthorizedOrganizer);
  }

  approve(): void {
    this.state().approve(this);
  }

  reject(reason: string): void {
    this.state().reject(this, reason);
  }

  cancel(reason: string): void {
    this.state().cancel(this, reason);
  }

  archive(now: Date): void {
    this.state().archive(this, now);
  }

  relocate(newBuildingId: string, newSpecificLocation: string, isAuthorizedOrganizer = false): void {
    this.state().relocate(this, newBuildingId, newSpecificLocation, isAuthorizedOrganizer);
  }

  handleScheduleOrLocationChange(isAuthorizedOrganizer: boolean): void {
    this.state().handleScheduleOrLocationChange(this, isAuthorizedOrganizer);
  }

  assertAcceptsRegistrations(): void {
    this.state().assertAcceptsRegistrations(this);
  }

  assertAcceptsReports(): void {
    this.state().assertAcceptsReports(this);
  }

  // ---- Comportamiento de negocio ----

  /**
   * Ampliación horaria de evento (MC-EVT-RF-04A, MC-RN-049, MC-RN-050).
   * La hora original de finalización se mantiene inmutable; no puede superar tope acumulativo de 2 horas.
   */
  extendEndTime(newEndTime: Date): void {
    if (newEndTime <= this._endTime) {
      throw new BusinessRuleException('La nueva hora de finalización debe ser posterior a la hora de cierre actual.');
    }

    const maxAllowedTime = new Date(this.originalEndTime.getTime() + MAX_EVENT_EXTENSION_MS);
    if (newEndTime > maxAllowedTime) {
      throw new BusinessRuleException(
        `La ampliación horaria no puede exceder el tope máximo de 2 horas sobre la hora original (${this.originalEndTime.toISOString()}) (MC-RN-049).`,
      );
    }

    this._endTime = newEndTime;
  }

  /**
   * Adjusts maximum capacity while enforcing `maxCapacity >= confirmedCount` (`MC-EVT-RF-03`, `MC-RN-047`).
   */
  adjustCapacity(newMaxCapacity: number | null, confirmedCount: number): void {
    if (newMaxCapacity !== null && newMaxCapacity < confirmedCount) {
      throw new ConflictException(
        'El cupo máximo no puede ser menor que los inscritos confirmados actuales.',
      );
    }

    this._maxCapacity = newMaxCapacity;
    this._availableCapacity = newMaxCapacity !== null ? newMaxCapacity - confirmedCount : null;
  }

  /**
   * Actualización de detalles antes o después de publicación (`MC-EVT-RF-03`).
   */
  updateDetails(params: Partial<EventProps>): void {
    if (params.title !== undefined) this._title = params.title;
    if (params.description !== undefined) this._description = params.description;
    if (params.category !== undefined) this._category = params.category;
    if (params.facultyId !== undefined) this._facultyId = params.facultyId;
    if (params.buildingId !== undefined) this._buildingId = params.buildingId;
    if (params.specificLocation !== undefined) this._specificLocation = params.specificLocation;
    if (params.startTime !== undefined) this._startTime = params.startTime;
    if (params.endTime !== undefined) this._endTime = params.endTime;
    if (params.accessType !== undefined) this._accessType = params.accessType;
    if (params.price !== undefined) this._price = params.price;
    if (params.isPublic !== undefined) this._isPublic = params.isPublic;
    if (params.requiresRegistration !== undefined) this._requiresRegistration = params.requiresRegistration;
    if (params.maxCapacity !== undefined) this._maxCapacity = params.maxCapacity;
    if (params.availableCapacity !== undefined) this._availableCapacity = params.availableCapacity;
    if (params.imageUrl !== undefined) this._imageUrl = params.imageUrl;
    if (params.tags !== undefined) this._tags = [...params.tags];
    if (params.modality !== undefined) this._modality = params.modality;
    if (params.paymentInstructions !== undefined) this._paymentInstructions = params.paymentInstructions;
  }

  /**
   * Duplicación rápida de actividad (`MC-EVT-RF-04D`, `MC-RN-053`).
   * Crea copia limpia en BORRADOR sin estado operativo previo, marca destacado ni motivos heredados.
   */
  cloneWithNewDates(newStartTime: Date, newEndTime: Date, newOrganizerId?: string, newOrganizerName?: string): Event {
    const copySuffix = ' (Copia)';
    const copiedTitle = this._title.endsWith(copySuffix)
      ? this._title.slice(0, MAX_TITLE_LENGTH)
      : `${this._title.slice(0, MAX_TITLE_LENGTH - copySuffix.length)}${copySuffix}`;

    return new Event({
      title: copiedTitle,
      description: this._description,
      category: this._category,
      facultyId: this._facultyId,
      organizerId: newOrganizerId ?? this.organizerId,
      organizerName: newOrganizerName ?? this.organizerName,
      buildingId: this._buildingId,
      specificLocation: this._specificLocation,
      startTime: newStartTime,
      endTime: newEndTime,
      originalEndTime: newEndTime,
      status: 'BORRADOR',
      accessType: this._accessType,
      price: this._price,
      isPublic: this._isPublic,
      requiresRegistration: this._requiresRegistration,
      maxCapacity: this._maxCapacity,
      availableCapacity: this._maxCapacity,
      imageUrl: this._imageUrl,
      tags: [...this._tags],
      modality: this._modality,
      paymentInstructions: this._paymentInstructions,
      isFeatured: false,
      rejectionReason: null,
      cancellationReason: null,
    });
  }

  getTemporalStatus(now: Date): TemporalStatus {
    if (now < this._startTime) return 'PROXIMO';
    if (now <= this._endTime) return 'EN_CURSO';
    return 'FINALIZADO';
  }

  hasEnded(now: Date): boolean {
    return this.getTemporalStatus(now) === 'FINALIZADO';
  }

  isOrganizedBy(userId: string): boolean {
    return this.organizerId === userId;
  }

  hasLimitedCapacity(): boolean {
    return this._maxCapacity !== null;
  }

  // ---- Uso exclusivo de los objetos State ----

  /** @internal Solo debe invocarse desde una implementación de EventState. */
  transitionTo(status: EventStatus): void {
    this._status = status;
  }

  /** @internal Solo debe invocarse desde una implementación de EventState. */
  registerRejectionReason(reason: string): void {
    this._rejectionReason = reason;
  }

  /** @internal Solo debe invocarse desde una implementación de EventState. */
  clearRejectionReason(): void {
    this._rejectionReason = null;
  }

  /** @internal Solo debe invocarse desde una implementación de EventState. */
  registerCancellationReason(reason: string): void {
    const normalized = typeof reason === 'string' ? reason.trim() : '';
    if (normalized.length < 5 || normalized.length > 500) {
      throw new BadRequestException(
        'Se requiere un motivo justificado para la cancelación (5 a 500 caracteres, RN-004 / D-11).',
      );
    }
    this._cancellationReason = normalized;
  }

  /** @internal Solo debe invocarse desde una implementación de EventState. */
  applyRelocation(newBuildingId: string, newSpecificLocation: string): void {
    this._buildingId = newBuildingId;
    this._specificLocation = newSpecificLocation;
  }

  private state() {
    return EventStateFactory.fromStatus(this._status);
  }
}

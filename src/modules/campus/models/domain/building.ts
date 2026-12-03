export const CAMPUS_PLACE_TYPES = [
  'AULA',
  'LABORATORIO',
  'AUDITORIO',
  'SALA_ESTUDIO',
  'OFICINA',
  'ZONA_DEPORTIVA',
  'OTRO',
] as const;

export type CampusPlaceType = (typeof CAMPUS_PLACE_TYPES)[number];

export interface CampusPlaceProps {
  id?: string;
  buildingId: string;
  name: string;
  floor: string;
  maxPhysicalCapacity: number;
  type?: CampusPlaceType | string;
  isActive: boolean;
}

export class CampusPlace {
  readonly id?: string;
  readonly buildingId: string;
  readonly name: string;
  readonly floor: string;
  readonly maxPhysicalCapacity: number;
  readonly type: CampusPlaceType | string;
  readonly isActive: boolean;

  constructor(props: CampusPlaceProps) {
    this.id = props.id;
    this.buildingId = props.buildingId;
    this.name = props.name;
    this.floor = props.floor;
    this.maxPhysicalCapacity = props.maxPhysicalCapacity;
    this.type = props.type ?? 'AULA';
    this.isActive = props.isActive;
  }
}

export const CAMPUS_SERVICE_TYPES = [
  'RESTAURANTE',
  'CAFETERIA',
  'BIBLIOTECA',
  'ENFERMERIA',
  'FOTOCOPIAS',
  'PARQUEADERO',
  'OFICINA',
] as const;

export type CampusServiceType = (typeof CAMPUS_SERVICE_TYPES)[number];

export interface CampusServiceProps {
  id?: string;
  name: string;
  serviceType: CampusServiceType;
  operatingHours: string | null;
  phone: string | null;
  buildingId: string;
  buildingName?: string;
  isActive?: boolean;
}

export class CampusService {
  readonly id?: string;
  readonly name: string;
  readonly serviceType: CampusServiceType;
  readonly operatingHours: string | null;
  readonly phone: string | null;
  readonly buildingId: string;
  readonly buildingName?: string;
  readonly isActive: boolean;

  constructor(props: CampusServiceProps) {
    this.id = props.id;
    this.name = props.name;
    this.serviceType = props.serviceType;
    this.operatingHours = props.operatingHours;
    this.phone = props.phone;
    this.buildingId = props.buildingId;
    this.buildingName = props.buildingName;
    this.isActive = props.isActive ?? true;
  }
}

export interface BuildingProps {
  id?: string;
  code: string;
  name: string;
  description: string | null;
  svgElementId: string | null;
  imageUrl: string | null;
  floorsCount: number;
  academicInfo: string | null;
  /** Ubicación en el mapa (WGS84). null si el edificio aún no está georreferenciado. */
  latitude?: number | null;
  longitude?: number | null;
  isActive: boolean;
  places?: CampusPlace[];
  services?: CampusService[];
}

export class Building {
  readonly id?: string;
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
  readonly svgElementId: string | null;
  readonly imageUrl: string | null;
  readonly floorsCount: number;
  readonly academicInfo: string | null;
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly isActive: boolean;
  readonly places: CampusPlace[];
  readonly services: CampusService[];

  constructor(props: BuildingProps) {
    this.id = props.id;
    this.code = props.code;
    this.name = props.name;
    this.description = props.description;
    this.svgElementId = props.svgElementId;
    this.imageUrl = props.imageUrl;
    this.floorsCount = props.floorsCount;
    this.academicInfo = props.academicInfo;
    this.latitude = props.latitude ?? null;
    this.longitude = props.longitude ?? null;
    this.isActive = props.isActive;
    this.places = props.places ? [...props.places] : [];
    this.services = props.services ? [...props.services] : [];
  }

  get hasSvgGeometry(): boolean {
    return Boolean(this.svgElementId && this.svgElementId.trim().length > 0);
  }
}

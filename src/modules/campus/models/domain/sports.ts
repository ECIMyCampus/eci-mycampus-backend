export interface SportsFacilityProps {
  id?: string;
  code: string;
  name: string;
  sportTypes: string[];
  svgElementId: string;
  /** Ubicación en el mapa (WGS84). null si el escenario aún no está georreferenciado. */
  latitude?: number | null;
  longitude?: number | null;
  isActive: boolean;
}

export class SportsFacility {
  readonly id?: string;
  readonly code: string;
  readonly name: string;
  readonly sportTypes: string[];
  readonly svgElementId: string;
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly isActive: boolean;

  constructor(props: SportsFacilityProps) {
    this.id = props.id;
    this.code = props.code;
    this.name = props.name;
    this.sportTypes = [...props.sportTypes];
    this.svgElementId = props.svgElementId;
    this.latitude = props.latitude ?? null;
    this.longitude = props.longitude ?? null;
    this.isActive = props.isActive;
  }
}


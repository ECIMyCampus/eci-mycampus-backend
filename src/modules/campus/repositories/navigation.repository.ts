export interface NavigationNodeRecord {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly category: string;
  readonly hasElevator: boolean;
  readonly buildingId: string | null;
}

export interface NavigationEdgeRecord {
  readonly fromCode: string;
  readonly toCode: string;
  readonly distanceMeters: number;
  readonly accessible: boolean;
  readonly instruction: string;
}

export interface NavigationGraphData {
  readonly nodes: NavigationNodeRecord[];
  readonly edges: NavigationEdgeRecord[];
}

export interface INavigationRepository {
  findActiveGraph(): Promise<NavigationGraphData>;
}

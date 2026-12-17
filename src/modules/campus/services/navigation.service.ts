import { BadRequestException, ResourceNotFoundException } from '../../../shared/errors/app.exception';
import type {
  CampusNodeDTO,
  NavigationQueryDTO,
  RouteResponseDTO,
  RouteStepDTO,
} from '../models/dto/navigation.dto';
import type {
  INavigationRepository,
  NavigationNodeRecord,
} from '../repositories/navigation.repository';

interface AdjacencyEdge {
  to: string;
  distanceMeters: number;
  accessible: boolean;
  instruction: string;
}

export interface INavigationService {
  getCampusNodes(): Promise<CampusNodeDTO[]>;
  calculateRoute(query: NavigationQueryDTO): Promise<RouteResponseDTO>;
}

export class NavigationServiceImpl implements INavigationService {
  constructor(private readonly navigationRepository: INavigationRepository) {}

  async getCampusNodes(): Promise<CampusNodeDTO[]> {
    const graph = await this.navigationRepository.findActiveGraph();
    return graph.nodes.map((n) => ({
      id: n.id,
      code: n.code,
      name: n.name,
      category: n.category,
      hasElevator: n.hasElevator,
      buildingId: n.buildingId,
    }));
  }

  async calculateRoute(query: NavigationQueryDTO): Promise<RouteResponseDTO> {
    const graph = await this.navigationRepository.findActiveGraph();
    const nodesByCode = new Map<string, NavigationNodeRecord>();
    const codeById = new Map<string, string>();
    const codeByBuildingId = new Map<string, string>();
    const adjacencyList = new Map<string, AdjacencyEdge[]>();

    for (const node of graph.nodes) {
      const normalizedCode = node.code.trim().toUpperCase();
      nodesByCode.set(normalizedCode, { ...node, code: normalizedCode });
      codeById.set(node.id, normalizedCode);
      if (node.buildingId) {
        codeByBuildingId.set(node.buildingId, normalizedCode);
      }
      adjacencyList.set(normalizedCode, []);
    }

    for (const edge of graph.edges) {
      if (!Number.isFinite(edge.distanceMeters) || edge.distanceMeters < 0) continue;
      const fromCode = edge.fromCode.trim().toUpperCase();
      const toCode = edge.toCode.trim().toUpperCase();
      if (fromCode === toCode) continue;
      if (!nodesByCode.has(fromCode) || !nodesByCode.has(toCode)) continue;

      adjacencyList.get(fromCode)!.push({
        to: toCode,
        distanceMeters: edge.distanceMeters,
        accessible: edge.accessible,
        instruction: edge.instruction,
      });
    }

    const resolveNode = (rawInput: string): NavigationNodeRecord | undefined => {
      const trimmed = rawInput.trim();
      const byCode = nodesByCode.get(trimmed.toUpperCase());
      if (byCode) return byCode;
      const codeFromId = codeById.get(trimmed) ?? codeByBuildingId.get(trimmed);
      return codeFromId ? nodesByCode.get(codeFromId) : undefined;
    };

    const fromNode = resolveNode(query.from);
    if (!fromNode) {
      throw new ResourceNotFoundException(`Punto de origen '${query.from}' no reconocido en el campus.`);
    }

    const toNode = resolveNode(query.to);
    if (!toNode) {
      throw new ResourceNotFoundException(`Punto de destino '${query.to}' no reconocido en el campus.`);
    }

    const fromCode = fromNode.code;
    const toCode = toNode.code;

    if (fromCode === toCode) {
      return {
        from: fromCode,
        to: toCode,
        totalDistanceMeters: 0,
        estimatedMinutes: 0,
        accessible: true,
        path: [fromCode],
        steps: [
          {
            stepNumber: 1,
            nodeId: fromCode,
            nodeName: fromNode.name,
            instruction: `Ya te encuentras en ${fromNode.name}.`,
            distanceMeters: 0,
          },
        ],
      };
    }

    // Dijkstra shortest path over active PostgreSQL campus pedestrian graph
    const distances = new Map<string, number>();
    const previous = new Map<string, { from: string; edge: AdjacencyEdge } | null>();
    const unvisited = new Set<string>();

    for (const code of nodesByCode.keys()) {
      distances.set(code, Infinity);
      previous.set(code, null);
      unvisited.add(code);
    }

    distances.set(fromCode, 0);

    while (unvisited.size > 0) {
      let current: string | null = null;
      let minDistance = Infinity;

      for (const code of unvisited) {
        const d = distances.get(code)!;
        if (d < minDistance) {
          minDistance = d;
          current = code;
        }
      }

      if (current === null || minDistance === Infinity) break;
      if (current === toCode) break;

      unvisited.delete(current);

      const edges = adjacencyList.get(current) ?? [];
      for (const edge of edges) {
        if (!unvisited.has(edge.to)) continue;
        if (query.accessibleOnly && !edge.accessible) continue;

        const alt = distances.get(current)! + edge.distanceMeters;
        if (alt < distances.get(edge.to)!) {
          distances.set(edge.to, alt);
          previous.set(edge.to, { from: current, edge });
        }
      }
    }

    const totalDistance = distances.get(toCode)!;
    if (totalDistance === Infinity) {
      throw new BadRequestException(
        `No existe una ruta ${query.accessibleOnly ? 'accesible para movilidad reducida ' : ''}entre ${fromCode} y ${toCode}.`,
      );
    }

    const path: string[] = [];
    const reverseSteps: { nodeCode: string; instruction: string; distanceMeters: number; accessible: boolean }[] = [];
    let curr: string | null = toCode;

    while (curr) {
      path.unshift(curr);
      const prev = previous.get(curr);
      if (prev) {
        reverseSteps.unshift({
          nodeCode: curr,
          instruction: prev.edge.instruction,
          distanceMeters: prev.edge.distanceMeters,
          accessible: prev.edge.accessible,
        });
        curr = prev.from;
      } else {
        break;
      }
    }

    const steps: RouteStepDTO[] = [
      {
        stepNumber: 1,
        nodeId: fromCode,
        nodeName: fromNode.name,
        instruction: `Inicia el recorrido en ${fromNode.name}.`,
        distanceMeters: 0,
      },
    ];

    for (let i = 0; i < reverseSteps.length; i += 1) {
      const s = reverseSteps[i]!;
      const nodeObj = nodesByCode.get(s.nodeCode)!;
      steps.push({
        stepNumber: i + 2,
        nodeId: s.nodeCode,
        nodeName: nodeObj.name,
        instruction: s.instruction,
        distanceMeters: s.distanceMeters,
      });
    }

    // Average walking speed ~70 m/min
    const estimatedMinutes = Math.max(1, Math.round(totalDistance / 70));
    const allEdgesAccessible = reverseSteps.every((s) => s.accessible);

    return {
      from: fromCode,
      to: toCode,
      totalDistanceMeters: totalDistance,
      estimatedMinutes,
      accessible: allEdgesAccessible,
      path,
      steps,
    };
  }
}

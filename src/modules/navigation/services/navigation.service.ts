import { BadRequestException, ResourceNotFoundException } from '../../../shared/errors/app.exception';
import type {
  CampusNodeDTO,
  NavigationQueryDTO,
  RouteResponseDTO,
  RouteStepDTO,
} from '../models/dto/navigation.dto';

interface CampusNodeInternal {
  id: string;
  code: string;
  name: string;
  category: string;
  hasElevator: boolean;
}

interface Edge {
  to: string;
  distanceMeters: number;
  accessible: boolean;
  instruction: string;
}

export interface INavigationService {
  getCampusNodes(): CampusNodeDTO[];
  calculateRoute(query: NavigationQueryDTO): RouteResponseDTO;
}

export class NavigationServiceImpl implements INavigationService {
  private readonly nodes: Map<string, CampusNodeInternal> = new Map([
    ['BLQ-A', { id: 'BLQ-A', code: 'BLQ-A', name: 'Bloque A - Aulas', category: 'ACADEMICO', hasElevator: true }],
    ['BLQ-B', { id: 'BLQ-B', code: 'BLQ-B', name: 'Bloque B - Laboratorios', category: 'LABORATORIO', hasElevator: true }],
    ['BLQ-C', { id: 'BLQ-C', code: 'BLQ-C', name: 'Bloque C - Rectoría y Administración', category: 'ADMINISTRATIVO', hasElevator: true }],
    ['BLQ-D', { id: 'BLQ-D', code: 'BLQ-D', name: 'Bloque D - Posgrados', category: 'ACADEMICO', hasElevator: true }],
    ['BLQ-E', { id: 'BLQ-E', code: 'BLQ-E', name: 'Bloque E - Cafetería Central', category: 'SERVICIOS', hasElevator: false }],
    ['BLQ-F', { id: 'BLQ-F', code: 'BLQ-F', name: 'Bloque F - Aulas', category: 'ACADEMICO', hasElevator: true }],
    ['BLQ-G', { id: 'BLQ-G', code: 'BLQ-G', name: 'Bloque G - Auditorio Mayor', category: 'AUDITORIO', hasElevator: true }],
    ['BLQ-H', { id: 'BLQ-H', code: 'BLQ-H', name: 'Bloque H - Decanaturas', category: 'ADMINISTRATIVO', hasElevator: true }],
    ['BLQ-I', { id: 'BLQ-I', code: 'BLQ-I', name: 'Bloque I - Talleres', category: 'TALLER', hasElevator: false }],
    ['BLQ-L', { id: 'BLQ-L', code: 'BLQ-L', name: 'Bloque L - Innovación y Desarrollo', category: 'INNOVACION', hasElevator: true }],
    ['BIB-LLR', { id: 'BIB-LLR', code: 'BIB-LLR', name: 'Biblioteca Central', category: 'BIBLIOTECA', hasElevator: true }],
    ['PLAZOLETA', { id: 'PLAZOLETA', code: 'PLAZOLETA', name: 'Plazoleta Central', category: 'ESPACIO_ABIERTO', hasElevator: true }],
    ['COLISEO', { id: 'COLISEO', code: 'COLISEO', name: 'Coliseo Deportivo', category: 'DEPORTIVO', hasElevator: true }],
  ]);

  private readonly adjacencyList: Map<string, Edge[]> = new Map();

  constructor() {
    this.initGraph();
  }

  private initGraph() {
    const addBiEdge = (from: string, to: string, distanceMeters: number, accessible: boolean) => {
      const fromNode = this.nodes.get(from);
      const toNode = this.nodes.get(to);
      const fromName = fromNode?.name ?? from;
      const toName = toNode?.name ?? to;

      if (!this.adjacencyList.has(from)) this.adjacencyList.set(from, []);
      if (!this.adjacencyList.has(to)) this.adjacencyList.set(to, []);

      this.adjacencyList.get(from)!.push({
        to,
        distanceMeters,
        accessible,
        instruction: `Avanza ${distanceMeters}m hacia ${toName}.`,
      });

      this.adjacencyList.get(to)!.push({
        to: from,
        distanceMeters,
        accessible,
        instruction: `Avanza ${distanceMeters}m hacia ${fromName}.`,
      });
    };

    addBiEdge('BLQ-A', 'PLAZOLETA', 50, true);
    addBiEdge('BLQ-B', 'PLAZOLETA', 60, true);
    addBiEdge('BLQ-C', 'PLAZOLETA', 40, true);
    addBiEdge('BLQ-D', 'BLQ-C', 70, true);
    addBiEdge('BLQ-E', 'PLAZOLETA', 35, true);
    addBiEdge('BLQ-F', 'BLQ-E', 65, true);
    addBiEdge('BLQ-G', 'BLQ-F', 80, true);
    addBiEdge('BLQ-H', 'BLQ-G', 55, true);
    addBiEdge('BLQ-I', 'BLQ-H', 90, false); // Escaleras no accesibles
    addBiEdge('BLQ-L', 'BLQ-B', 120, true);
    addBiEdge('BLQ-L', 'COLISEO', 150, true);
    addBiEdge('BIB-LLR', 'PLAZOLETA', 45, true);
    addBiEdge('COLISEO', 'BLQ-A', 180, true);
  }

  getCampusNodes(): CampusNodeDTO[] {
    return Array.from(this.nodes.values()).map((n) => ({
      id: n.id,
      code: n.code,
      name: n.name,
      category: n.category,
      hasElevator: n.hasElevator,
    }));
  }

  calculateRoute(query: NavigationQueryDTO): RouteResponseDTO {
    const fromId = query.from.trim().toUpperCase();
    const toId = query.to.trim().toUpperCase();

    if (!this.nodes.has(fromId)) {
      throw new ResourceNotFoundException(`Punto de origen '${query.from}' no reconocido en el campus.`);
    }
    if (!this.nodes.has(toId)) {
      throw new ResourceNotFoundException(`Punto de destino '${query.to}' no reconocido en el campus.`);
    }

    if (fromId === toId) {
      const node = this.nodes.get(fromId)!;
      return {
        from: fromId,
        to: toId,
        totalDistanceMeters: 0,
        estimatedMinutes: 0,
        accessible: true,
        path: [fromId],
        steps: [
          {
            stepNumber: 1,
            nodeId: fromId,
            nodeName: node.name,
            instruction: `Ya te encuentras en ${node.name}.`,
            distanceMeters: 0,
          },
        ],
      };
    }

    // Algoritmo de Dijkstra para la ruta más corta
    const distances = new Map<string, number>();
    const previous = new Map<string, { from: string; edge: Edge } | null>();
    const unvisited = new Set<string>();

    for (const code of this.nodes.keys()) {
      distances.set(code, Infinity);
      previous.set(code, null);
      unvisited.add(code);
    }

    distances.set(fromId, 0);

    while (unvisited.size > 0) {
      let current: string | null = null;
      let minDistance = Infinity;

      for (const node of unvisited) {
        const d = distances.get(node)!;
        if (d < minDistance) {
          minDistance = d;
          current = node;
        }
      }

      if (current === null || minDistance === Infinity) break;
      if (current === toId) break;

      unvisited.delete(current);

      const edges = this.adjacencyList.get(current) ?? [];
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

    const totalDistance = distances.get(toId)!;
    if (totalDistance === Infinity) {
      throw new BadRequestException(
        `No existe una ruta ${query.accessibleOnly ? 'accesible para movilidad reducida ' : ''}entre ${fromId} y ${toId}.`,
      );
    }

    // Reconstruir camino
    const path: string[] = [];
    const steps: RouteStepDTO[] = [];
    let curr: string | null = toId;

    const reverseSteps: { nodeId: string; instruction: string; distanceMeters: number }[] = [];

    while (curr) {
      path.unshift(curr);
      const prev = previous.get(curr);
      if (prev) {
        reverseSteps.unshift({
          nodeId: curr,
          instruction: prev.edge.instruction,
          distanceMeters: prev.edge.distanceMeters,
        });
        curr = prev.from;
      } else {
        break;
      }
    }

    const startNode = this.nodes.get(fromId)!;
    steps.push({
      stepNumber: 1,
      nodeId: fromId,
      nodeName: startNode.name,
      instruction: `Inicia el recorrido en ${startNode.name}.`,
      distanceMeters: 0,
    });

    for (let i = 0; i < reverseSteps.length; i++) {
      const s = reverseSteps[i];
      const nodeObj = this.nodes.get(s.nodeId)!;
      steps.push({
        stepNumber: i + 2,
        nodeId: s.nodeId,
        nodeName: nodeObj.name,
        instruction: s.instruction,
        distanceMeters: s.distanceMeters,
      });
    }

    // Velocidad peatonal promedio 1.2 m/s (~72 m/min)
    const estimatedMinutes = Math.max(1, Math.round(totalDistance / 70));

    return {
      from: fromId,
      to: toId,
      totalDistanceMeters: totalDistance,
      estimatedMinutes,
      accessible: true,
      path,
      steps,
    };
  }
}

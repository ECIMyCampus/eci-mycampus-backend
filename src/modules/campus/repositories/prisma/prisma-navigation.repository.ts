import type { PrismaClient } from '@prisma/client';
import type {
  INavigationRepository,
  NavigationEdgeRecord,
  NavigationGraphData,
  NavigationNodeRecord,
} from '../navigation.repository';

export class PrismaNavigationRepository implements INavigationRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findActiveGraph(): Promise<NavigationGraphData> {
    const [nodeEntities, edgeEntities] = await Promise.all([
      this.prisma.navigationNode.findMany({
        where: { isActive: true },
        orderBy: { code: 'asc' },
      }),
      this.prisma.navigationEdge.findMany({
        where: {
          fromNode: { isActive: true },
          toNode: { isActive: true },
        },
        include: {
          fromNode: { select: { code: true } },
          toNode: { select: { code: true } },
        },
        orderBy: [{ fromNode: { code: 'asc' } }, { toNode: { code: 'asc' } }],
      }),
    ]);

    const nodes: NavigationNodeRecord[] = nodeEntities.map((n) => ({
      id: n.id,
      code: n.code,
      name: n.name,
      category: n.category,
      hasElevator: n.hasElevator,
      buildingId: n.buildingId,
    }));

    const edges: NavigationEdgeRecord[] = edgeEntities
      .filter((e) => Number.isFinite(e.distanceMeters) && e.distanceMeters >= 0 && e.fromNode.code !== e.toNode.code)
      .map((e) => ({
        fromCode: e.fromNode.code,
        toCode: e.toNode.code,
        distanceMeters: e.distanceMeters,
        accessible: e.accessible,
        instruction: e.instruction,
      }));

    return { nodes, edges };
  }
}

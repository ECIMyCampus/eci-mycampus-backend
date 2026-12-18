import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { NAVIGATION_BIDIRECTIONAL_EDGES, reconcileNavigationGraph } from '../../../prisma/seed.js';

interface InMemoryNavNode {
  id: string;
  code: string;
  name: string;
  category: string;
  hasElevator: boolean;
  buildingId: string | null;
  isActive: boolean;
}

interface InMemoryNavEdge {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  distanceMeters: number;
  accessible: boolean;
  instruction: string;
  isSeedManaged: boolean;
}

function createInMemoryNavigationPrismaStub() {
  let seq = 1;
  const nodes = new Map<string, InMemoryNavNode>();
  const edges = new Map<string, InMemoryNavEdge>();

  const edgeKey = (fromNodeId: string, toNodeId: string) => `${fromNodeId}::${toNodeId}`;

  const txStub = {
    navigationNode: {
      upsert: async (args: {
        where: { code: string };
        update: Omit<InMemoryNavNode, 'id' | 'code'>;
        create: Omit<InMemoryNavNode, 'id'>;
      }) => {
        const existing = [...nodes.values()].find((n) => n.code === args.where.code);
        if (existing) {
          const updated: InMemoryNavNode = { ...existing, ...args.update };
          nodes.set(updated.id, updated);
          return updated;
        }
        const created: InMemoryNavNode = { id: `node-${seq++}`, ...args.create };
        nodes.set(created.id, created);
        return created;
      },
    },
    navigationEdge: {
      updateMany: async (args: {
        where: { fromNodeId: string; toNodeId: string; isSeedManaged: boolean };
        data: { distanceMeters: number; accessible: boolean; instruction: string };
      }) => {
        const existing = edges.get(edgeKey(args.where.fromNodeId, args.where.toNodeId));
        if (!existing || existing.isSeedManaged !== args.where.isSeedManaged) {
          return { count: 0 };
        }
        edges.set(edgeKey(existing.fromNodeId, existing.toNodeId), {
          ...existing,
          ...args.data,
        });
        return { count: 1 };
      },
      createMany: async (args: {
        data: Array<Omit<InMemoryNavEdge, 'id'>>;
        skipDuplicates?: boolean;
      }) => {
        let count = 0;
        for (const row of args.data) {
          const key = edgeKey(row.fromNodeId, row.toNodeId);
          if (edges.has(key)) {
            if (args.skipDuplicates) continue;
            throw new Error(`Unique constraint failed on (${key})`);
          }
          edges.set(key, { id: `edge-${seq++}`, ...row });
          count += 1;
        }
        return { count };
      },
      findMany: async (args?: { where?: { isSeedManaged?: boolean } }) => {
        const list = [...edges.values()];
        if (args?.where?.isSeedManaged === undefined) return list;
        return list.filter((e) => e.isSeedManaged === args.where?.isSeedManaged);
      },
      deleteMany: async (args: { where: { id: { in: string[] }; isSeedManaged: boolean } }) => {
        const targetIds = new Set(args.where.id.in);
        let count = 0;
        for (const [key, value] of edges.entries()) {
          if (targetIds.has(value.id) && value.isSeedManaged === args.where.isSeedManaged) {
            edges.delete(key);
            count += 1;
          }
        }
        return { count };
      },
    },
  };

  const prisma = {
    $transaction: async <T>(fn: (tx: typeof txStub) => Promise<T>): Promise<T> => fn(txStub),
  } as unknown as PrismaClient;

  return { prisma, nodes, edges, edgeKey };
}

describe('reconcileNavigationGraph (seed vs manual ownership)', () => {
  it('preserves manual edges matching seed keys, updates seed-owned edges, and deletes only obsolete seed edges', async () => {
    const stub = createInMemoryNavigationPrismaStub();
    const buildingIds = new Map<string, string>([
      ['BLQ-A', 'b-a'],
      ['BLQ-D', 'b-d'],
      ['BLQ-L', 'b-l'],
      ['BIB-LLR', 'b-bib'],
    ]);

    // 1) Initial seed
    await reconcileNavigationGraph(stub.prisma, buildingIds, NAVIGATION_BIDIRECTIONAL_EDGES);

    const nodeA = [...stub.nodes.values()].find((n) => n.code === 'BLQ-A')!;
    const nodeD = [...stub.nodes.values()].find((n) => n.code === 'BLQ-D')!;
    const nodeL = [...stub.nodes.values()].find((n) => n.code === 'BLQ-L')!;
    const nodeColiseo = [...stub.nodes.values()].find((n) => n.code === 'COLISEO')!;
    const nodePlazoleta = [...stub.nodes.values()].find((n) => n.code === 'PLAZOLETA')!;

    // 2) Manual edge between two seed nodes + custom node with manual edge to seed node
    const customNode: InMemoryNavNode = {
      id: 'node-custom',
      code: 'MIRADOR',
      name: 'Mirador Manual',
      category: 'ESPACIO_ABIERTO',
      hasElevator: true,
      buildingId: null,
      isActive: true,
    };
    stub.nodes.set(customNode.id, customNode);
    stub.edges.set(stub.edgeKey(nodeA.id, nodeD.id), {
      id: 'edge-manual-a-d',
      fromNodeId: nodeA.id,
      toNodeId: nodeD.id,
      distanceMeters: 99,
      accessible: false,
      instruction: 'Atajo manual administrado',
      isSeedManaged: false,
    });
    stub.edges.set(stub.edgeKey(customNode.id, nodeA.id), {
      id: 'edge-manual-custom',
      fromNodeId: customNode.id,
      toNodeId: nodeA.id,
      distanceMeters: 30,
      accessible: true,
      instruction: 'Acceso manual mirador',
      isSeedManaged: false,
    });

    // 3) Reconciliation declaring BLQ-A <-> BLQ-D in seed and updating BLQ-A <-> PLAZOLETA
    const overlappingSeedEdges = NAVIGATION_BIDIRECTIONAL_EDGES.map((edge) =>
      edge.from === 'BLQ-A' && edge.to === 'PLAZOLETA' ? { ...edge, distanceMeters: 52 } : edge,
    ).concat([{ from: 'BLQ-A', to: 'BLQ-D', distanceMeters: 40, accessible: true }]);

    await reconcileNavigationGraph(stub.prisma, buildingIds, overlappingSeedEdges);

    // Manual edge A -> D preserves isSeedManaged=false and original attributes
    expect(stub.edges.get(stub.edgeKey(nodeA.id, nodeD.id))).toMatchObject({
      id: 'edge-manual-a-d',
      distanceMeters: 99,
      accessible: false,
      instruction: 'Atajo manual administrado',
      isSeedManaged: false,
    });
    // Reverse edge D -> A did not exist and is created as seed-owned
    expect(stub.edges.get(stub.edgeKey(nodeD.id, nodeA.id))).toMatchObject({
      distanceMeters: 40,
      accessible: true,
      isSeedManaged: true,
    });
    // Existing seed edge is updated
    expect(stub.edges.get(stub.edgeKey(nodeA.id, nodePlazoleta.id))).toMatchObject({
      distanceMeters: 52,
      isSeedManaged: true,
    });

    // 4) Second reconciliation removing BLQ-A <-> BLQ-D and BLQ-L <-> COLISEO from seed
    const reducedEdges = NAVIGATION_BIDIRECTIONAL_EDGES.filter(
      (edge) => !(edge.from === 'BLQ-L' && edge.to === 'COLISEO'),
    );
    await reconcileNavigationGraph(stub.prisma, buildingIds, reducedEdges);

    // Manual edge A -> D remains intact
    expect(stub.edges.get(stub.edgeKey(nodeA.id, nodeD.id))).toMatchObject({
      id: 'edge-manual-a-d',
      distanceMeters: 99,
      accessible: false,
      instruction: 'Atajo manual administrado',
      isSeedManaged: false,
    });
    // Reverse D -> A (seed) disappears once obsolete
    expect(stub.edges.get(stub.edgeKey(nodeD.id, nodeA.id))).toBeUndefined();
    // Obsolete seed edge BLQ-L <-> COLISEO disappears in both directions
    expect(stub.edges.get(stub.edgeKey(nodeL.id, nodeColiseo.id))).toBeUndefined();
    expect(stub.edges.get(stub.edgeKey(nodeColiseo.id, nodeL.id))).toBeUndefined();
    // Custom node and its manual connection remain intact
    expect(stub.nodes.get(customNode.id)).toEqual(customNode);
    expect(stub.edges.get(stub.edgeKey(customNode.id, nodeA.id))).toMatchObject({
      id: 'edge-manual-custom',
      isSeedManaged: false,
    });
  });
});

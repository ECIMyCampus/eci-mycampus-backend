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
  it('preserva aristas manuales coincidentes con el seed, actualiza aristas seed y elimina solo aristas seed obsoletas', async () => {
    const stub = createInMemoryNavigationPrismaStub();
    const buildingIds = new Map<string, string>([
      ['BLQ-A', 'b-a'],
      ['BLQ-D', 'b-d'],
      ['BLQ-L', 'b-l'],
      ['BIB-LLR', 'b-bib'],
    ]);

    // 1) Siembra inicial
    await reconcileNavigationGraph(stub.prisma, buildingIds, NAVIGATION_BIDIRECTIONAL_EDGES);

    const nodeA = [...stub.nodes.values()].find((n) => n.code === 'BLQ-A')!;
    const nodeD = [...stub.nodes.values()].find((n) => n.code === 'BLQ-D')!;
    const nodeL = [...stub.nodes.values()].find((n) => n.code === 'BLQ-L')!;
    const nodeColiseo = [...stub.nodes.values()].find((n) => n.code === 'COLISEO')!;
    const nodePlazoleta = [...stub.nodes.values()].find((n) => n.code === 'PLAZOLETA')!;

    // 2) Arista manual entre dos nodos del seed + nodo personalizado con arista manual hacia nodo seed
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

    // 3) Reconciliación declarando BLQ-A <-> BLQ-D en el seed y actualizando BLQ-A <-> PLAZOLETA
    const overlappingSeedEdges = NAVIGATION_BIDIRECTIONAL_EDGES.map((edge) =>
      edge.from === 'BLQ-A' && edge.to === 'PLAZOLETA' ? { ...edge, distanceMeters: 52 } : edge,
    ).concat([{ from: 'BLQ-A', to: 'BLQ-D', distanceMeters: 40, accessible: true }]);

    await reconcileNavigationGraph(stub.prisma, buildingIds, overlappingSeedEdges);

    // La arista manual A -> D conserva isSeedManaged=false y sus atributos originales
    expect(stub.edges.get(stub.edgeKey(nodeA.id, nodeD.id))).toMatchObject({
      id: 'edge-manual-a-d',
      distanceMeters: 99,
      accessible: false,
      instruction: 'Atajo manual administrado',
      isSeedManaged: false,
    });
    // La arista inversa D -> A no existía y sí se crea propiedad del seed
    expect(stub.edges.get(stub.edgeKey(nodeD.id, nodeA.id))).toMatchObject({
      distanceMeters: 40,
      accessible: true,
      isSeedManaged: true,
    });
    // La arista que ya era del seed se actualiza
    expect(stub.edges.get(stub.edgeKey(nodeA.id, nodePlazoleta.id))).toMatchObject({
      distanceMeters: 52,
      isSeedManaged: true,
    });

    // 4) Segunda reconciliación retirando BLQ-A <-> BLQ-D y BLQ-L <-> COLISEO del seed
    const reducedEdges = NAVIGATION_BIDIRECTIONAL_EDGES.filter(
      (edge) => !(edge.from === 'BLQ-L' && edge.to === 'COLISEO'),
    );
    await reconcileNavigationGraph(stub.prisma, buildingIds, reducedEdges);

    // La arista manual A -> D continúa existiendo intacta
    expect(stub.edges.get(stub.edgeKey(nodeA.id, nodeD.id))).toMatchObject({
      id: 'edge-manual-a-d',
      distanceMeters: 99,
      accessible: false,
      instruction: 'Atajo manual administrado',
      isSeedManaged: false,
    });
    // La inversa D -> A (seed) sí desaparece al volverse obsoleta
    expect(stub.edges.get(stub.edgeKey(nodeD.id, nodeA.id))).toBeUndefined();
    // La arista seed obsoleta BLQ-L <-> COLISEO desaparece en ambas direcciones
    expect(stub.edges.get(stub.edgeKey(nodeL.id, nodeColiseo.id))).toBeUndefined();
    expect(stub.edges.get(stub.edgeKey(nodeColiseo.id, nodeL.id))).toBeUndefined();
    // El nodo personalizado y su conexión manual siguen intactos
    expect(stub.nodes.get(customNode.id)).toEqual(customNode);
    expect(stub.edges.get(stub.edgeKey(customNode.id, nodeA.id))).toMatchObject({
      id: 'edge-manual-custom',
      isSeedManaged: false,
    });
  });
});

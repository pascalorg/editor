import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { nodeRegistry, registerNode } from '../registry/registry'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  ItemNode,
  LevelNode,
  RockNode,
  ShelfNode,
  SiteNode,
  SlabNode,
} from '../schema'
import { createHostedCutterHoleLookup, hostedCutterHoles } from './object-cuts'

type Point = [number, number]

const square = (x: number, z: number, half: number): Point[] => [
  [x - half, z - half],
  [x + half, z - half],
  [x + half, z + half],
  [x - half, z + half],
]

const asset = { category: 'test', name: 'Test', thumbnail: '', src: '/test' }

function cutter(id: string, parentId: string, position: [number, number, number], host: string) {
  return ItemNode.parse({
    id,
    parentId,
    position,
    asset: { ...asset, id, dimensions: [1, 1, 1] },
    source: {
      kind: 'script',
      script: 'a'.repeat(64),
      artifact: 'b'.repeat(64),
      manifest: {
        bounds: { min: [-0.5, -1, -0.5], max: [0.5, 1, 0.5] },
        triangles: 12,
        cutters: [{ host, polygon: square(0, 0, 0.5), minY: -1, maxY: 1 }],
      },
    },
  })
}

/** Two overlapping floors on a raised base plate, a ceiling, and one of each thing that cuts them. */
function scene() {
  const nodes = [
    SiteNode.parse({
      id: 'site_cuts',
      polygon: { type: 'polygon', points: square(0, 0, 30) },
      children: ['building_cuts', 'rock_cuts'],
    }),
    BuildingNode.parse({ id: 'building_cuts', parentId: 'site_cuts', children: ['level_cuts'] }),
    LevelNode.parse({ id: 'level_cuts', parentId: 'building_cuts', level: 0 }),
    SlabNode.parse({
      id: 'slab_base',
      parentId: 'level_cuts',
      polygon: square(0, 0, 10),
      plateRole: 'base',
      floorHeight: 0.65,
      referenceFloorElevation: 0.05,
    }),
    SlabNode.parse({
      id: 'slab_low',
      parentId: 'level_cuts',
      polygon: square(-4, 0, 3),
      elevation: 0.2,
    }),
    SlabNode.parse({
      id: 'slab_high',
      parentId: 'level_cuts',
      polygon: square(-3, 0, 3),
      elevation: 0.4,
    }),
    CeilingNode.parse({ id: 'ceiling_cuts', parentId: 'level_cuts', polygon: square(0, 0, 10) }),
    cutter('item_on_high', 'level_cuts', [-3, 0, 0], 'mounted'),
    cutter('item_on_low', 'level_cuts', [-6.5, 0, 0], 'slab'),
    { ...cutter('item_held_low', 'level_cuts', [-4, 0, 2], 'slab'), supportSlabId: 'slab_low' },
    { ...cutter('item_on_ground', 'level_cuts', [4, 0, 4], 'slab'), supportSlabId: 'ground' },
    cutter('item_for_ceiling', 'level_cuts', [2, 0, 2], 'ceiling'),
    ItemNode.parse({
      id: 'item_recessed',
      parentId: 'ceiling_cuts',
      position: [5, 0, 5],
      asset: {
        ...asset,
        id: 'item_recessed',
        attachTo: 'ceiling',
        recessed: true,
        dimensions: [1, 1, 1],
      },
    }),
    ShelfNode.parse({ id: 'shelf_level', parentId: 'level_cuts', position: [6, 0, -6] }),
    ShelfNode.parse({ id: 'shelf_ceiling', parentId: 'ceiling_cuts', position: [-6, 0, -6] }),
    RockNode.parse({
      id: 'rock_cuts',
      parentId: 'site_cuts',
      polygon: square(8, -8, 1.5),
      height: 4,
      seed: 3,
    }),
  ] as AnyNode[]
  return Object.fromEntries(nodes.map((node) => [node.id, node])) as Record<string, AnyNode>
}

describe('one lookup for every surface of a scene', () => {
  let restore = () => {}
  beforeEach(() => {
    restore = nodeRegistry._snapshot()
  })
  afterEach(() => restore())

  const expectParity = (nodes: Record<string, AnyNode>) => {
    const lookup = createHostedCutterHoleLookup(nodes)
    const counts: Record<string, number> = {}
    for (const node of Object.values(nodes)) {
      if (node.type !== 'slab' && node.type !== 'ceiling') continue
      const alone = hostedCutterHoles(node, nodes)
      expect(lookup.hostedCutterHoles(node)).toEqual(alone)
      expect(lookup.withHostedCutterHoles(node).holes).toEqual([...node.holes, ...alone])
      counts[node.id] = alone.length
    }
    return counts
  }

  test('cuts each surface as a read of that surface alone does', () => {
    expect(expectParity(scene())).toEqual({
      slab_base: 1,
      slab_low: 2,
      slab_high: 1,
      ceiling_cuts: 1,
    })
  })

  test('asks a kind that publishes its own cuts, wherever it stands, and an outline-only plugin', () => {
    registerNode({
      kind: 'shelf',
      schema: ShelfNode,
      schemaVersion: 1,
      capabilities: { ceilingCut: { buildCeilingHole: () => square(-6, -6, 0.2) } },
    } as never)
    expect(expectParity(scene())).toMatchObject({ slab_base: 1, ceiling_cuts: 2 })

    registerNode({
      kind: 'item',
      schema: ItemNode,
      schemaVersion: 1,
      capabilities: {
        cuts: () => [
          {
            host: { nodeId: 'slab_base', surfaceId: 'top' },
            shape: { kind: 'circle', center: [0, 0], radius: 0.5 },
            depth: 'through',
          },
        ],
      },
    } as never)
    // Every item of the level now opens the base plate, and none of the floors above it.
    expect(expectParity(scene())).toMatchObject({ slab_base: 6, slab_low: 0, slab_high: 0 })
  })
})

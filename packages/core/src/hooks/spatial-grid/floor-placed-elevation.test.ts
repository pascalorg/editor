import { beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { encodeTerrainField } from '../../lib/terrain-codec'
import { applyHeightPatch, createTerrainField, flattenPatch } from '../../lib/terrain-field'
import { nodeRegistry, registerNode } from '../../registry'
import type { AnyNodeDefinition } from '../../registry/types'
import type { AnyNode, SlabNode } from '../../schema'
import useScene from '../../store/use-scene'
import {
  GROUND_SUPPORT_ID,
  getFloorPlacedElevation,
  getFloorStackedPosition,
} from './floor-placed-elevation'
import { spatialGridManager } from './spatial-grid-manager'

const LEVEL_ID = 'level_test'

function makeDefinition(
  kind: AnyNode['type'],
  capabilities: AnyNodeDefinition['capabilities'] = {},
): AnyNodeDefinition {
  return {
    kind,
    schemaVersion: 1,
    schema: z.object({ type: z.literal(kind) }) as never,
    category: 'utility',
    defaults: () => ({}) as never,
    capabilities,
  }
}

function makeLevel(): AnyNode {
  return {
    id: LEVEL_ID,
    type: 'level',
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    children: [],
    level: 0,
  } as AnyNode
}

function makeFloorNode(overrides: Partial<AnyNode> = {}): AnyNode {
  return {
    id: 'item_test',
    type: 'item',
    object: 'node',
    parentId: LEVEL_ID,
    visible: true,
    metadata: {},
    children: [],
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    asset: {
      id: 'asset_test',
      category: 'test',
      name: 'Test',
      thumbnail: '',
      src: 'asset:test',
      dimensions: [1, 1, 1],
      source: 'library',
    },
    ...overrides,
  } as AnyNode
}

function addSlab(polygon: Array<[number, number]>, elevation: number, id = `slab_${elevation}`) {
  const slab = {
    id,
    type: 'slab',
    object: 'node',
    parentId: LEVEL_ID,
    visible: true,
    metadata: {},
    children: [],
    polygon,
    holes: [],
    holeMetadata: [],
    elevation,
    thickness: Math.max(elevation, 0),
    recessed: elevation < 0,
    autoFromWalls: false,
  } as SlabNode
  spatialGridManager.handleNodeCreated(slab as AnyNode, LEVEL_ID)
}

function nodesFor(...nodes: AnyNode[]): Record<string, AnyNode> {
  return Object.fromEntries(nodes.map((node) => [node.id, node]))
}

/** A point on the plateau below, and the ground height there. */
const ON_PLATEAU: [number, number, number] = [3, 0, 3]
const PLATEAU_HEIGHT = 2.5

/** A site whose ground is a 2.5 m plateau over x,z ∈ [2,5] and flat at 0 elsewhere. */
function makeSite(): AnyNode {
  const base = createTerrainField({ cols: 17, rows: 17, spacing: 1, origin: [-8, -8] })
  const patch = flattenPatch(base, { minX: 2, minZ: 2, maxX: 5, maxZ: 5 }, PLATEAU_HEIGHT)
  return {
    id: 'site_test',
    type: 'site',
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    children: [],
    terrain: encodeTerrainField(applyHeightPatch(base, patch as never)),
  } as unknown as AnyNode
}

describe('floor-placed elevation resolver', () => {
  beforeEach(() => {
    nodeRegistry._reset()
    spatialGridManager.clear()
    useScene.setState({ nodes: {} })
  })

  test('returns 0 without a floorPlaced capability', () => {
    registerNode(makeDefinition('item'))
    addSlab(
      [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ],
      0.4,
    )

    const level = makeLevel()
    const node = makeFloorNode()

    expect(
      getFloorPlacedElevation({
        node,
        nodes: nodesFor(level, node),
        position: [0, 0, 0],
        rotation: [0, 0, 0],
      }),
    ).toBe(0)
  })

  test('items pinned to the base follow solid platforms while ignoring an open mezzanine above', () => {
    registerNode(
      makeDefinition('item', {
        floorPlaced: { footprint: () => ({ dimensions: [1, 1, 1], rotation: [0, 0, 0] }) },
      }),
    )
    const polygon: [number, number][] = [
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2],
    ]
    const level = makeLevel()
    const base = {
      id: 'slab_base',
      type: 'slab',
      parentId: LEVEL_ID,
      polygon,
      holes: [],
      elevation: 0.05,
      thickness: 0.05,
      plateRole: 'base',
    } as SlabNode
    const platform = {
      ...base,
      id: 'slab_platform',
      elevation: 0.55,
      thickness: 0.5,
      plateRole: 'platform',
    } as SlabNode
    const mezzanine = {
      ...base,
      id: 'slab_mezzanine',
      elevation: 2,
      thickness: 0.2,
      plateRole: undefined,
      support: 'open',
    } as SlabNode
    const item = makeFloorNode({ supportSlabId: base.id } as Partial<AnyNode>)
    for (const slab of [base, platform, mezzanine])
      spatialGridManager.handleNodeCreated(slab, LEVEL_ID)
    const nodes = nodesFor(level, base, platform, mezzanine, item)
    expect(getFloorPlacedElevation({ node: item, nodes, position: [0, 0, 0] })).toBe(0.55)
    expect(
      getFloorPlacedElevation({ node: item, nodes, position: [0, 0, 0], maxElevation: 0.1 }),
    ).toBe(0.05)
  })

  test("what stands on a room's scripted floor stands on the planks' top; beside it, on the plate", () => {
    registerNode(
      makeDefinition('item', {
        floorPlaced: { footprint: () => ({ dimensions: [1, 0.01, 1], rotation: [0, 0, 0] }) },
      }),
    )
    const room: [number, number][] = [
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2],
    ]
    const plate = {
      id: 'slab_plate',
      type: 'slab',
      parentId: LEVEL_ID,
      boundary: 'auto',
      plateRole: 'base',
      polygon: [
        [-2, -2],
        [6, -2],
        [6, 2],
        [-2, 2],
      ],
      holes: [],
      elevation: 0.05,
      thickness: 0.05,
      zoneIds: ['zone_living', 'zone_hall'],
    } as unknown as SlabNode
    // 18 mm planks laid from the floor's surface, y = 0.
    const living = {
      id: 'zone_living',
      type: 'zone',
      parentId: LEVEL_ID,
      polygon: room,
      holes: [],
      floor: { script: { manifest: { bounds: { min: [-2, 0, -2], max: [2, 0.018, 2] } } } },
    } as unknown as AnyNode
    const hall = {
      id: 'zone_hall',
      type: 'zone',
      parentId: LEVEL_ID,
      polygon: room.map(([x, z]) => [x + 4, z]),
      holes: [],
    } as unknown as AnyNode
    const level = { ...makeLevel(), children: [plate.id, living.id, hall.id] } as AnyNode
    spatialGridManager.handleNodeCreated(plate as AnyNode, LEVEL_ID)
    const rug = makeFloorNode()
    const nodes = nodesFor(level, plate as AnyNode, living, hall, rug)

    // The rug lies on the planks (0.05 plate + 1 mm under the build + 18 mm), not in them.
    expect(getFloorPlacedElevation({ node: rug, nodes, position: [0, 0, 0] })).toBeCloseTo(0.069, 9)
    // In the hall, which has no floor script, it lies on the plate.
    expect(getFloorPlacedElevation({ node: rug, nodes, position: [4, 0, 0] })).toBe(0.05)
    // A support pinned to the plate reads the same surface.
    const pinned = { ...rug, supportSlabId: plate.id } as AnyNode
    expect(
      getFloorPlacedElevation({
        node: pinned,
        nodes: { ...nodes, [pinned.id]: pinned },
        position: [0, 0, 0],
      }),
    ).toBeCloseTo(0.069, 9)
  })

  test("what stands on a slab's scripted surface stands on the build's top; off it, on the level", () => {
    registerNode(
      makeDefinition('item', {
        floorPlaced: { footprint: () => ({ dimensions: [1, 0.01, 1], rotation: [0, 0, 0] }) },
      }),
    )
    // 25 mm decking laid from the terrace's top, y = 0.
    const terrace = {
      id: 'slab_terrace',
      type: 'slab',
      parentId: LEVEL_ID,
      polygon: [
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ],
      holes: [],
      elevation: 0.3,
      thickness: 0.3,
      surfaceScript: { manifest: { bounds: { min: [-2, 0, -2], max: [2, 0.025, 2] } } },
    } as unknown as SlabNode
    const level = { ...makeLevel(), children: [terrace.id] } as AnyNode
    spatialGridManager.handleNodeCreated(terrace as AnyNode, LEVEL_ID)
    const chair = makeFloorNode()
    const nodes = nodesFor(level, terrace as AnyNode, chair)

    // The chair stands on the boards (0.3 slab + 1 mm under the build + 25 mm), not in them.
    expect(getFloorPlacedElevation({ node: chair, nodes, position: [0, 0, 0] })).toBeCloseTo(
      0.326,
      9,
    )
    expect(getFloorPlacedElevation({ node: chair, nodes, position: [6, 0, 0] })).toBe(0)
    const bare = { ...terrace, surfaceScript: undefined } as AnyNode
    expect(
      getFloorPlacedElevation({
        node: chair,
        nodes: { ...nodes, [bare.id]: bare },
        position: [0, 0, 0],
      }),
    ).toBe(0.3)
  })

  test('floor obstacles follow child-derived footprints through edits and parent moves', () => {
    registerNode(
      makeDefinition('cabinet', {
        floorPlaced: {
          collides: true,
          footprints: (_, ctx) => {
            const child = ctx?.nodes['cabinet-module_child'] as {
              position: [number, number, number]
            }
            return [{ position: child.position, dimensions: [1, 1, 1], rotation: [0, 0, 0] }]
          },
        },
      }),
    )
    const lower = { ...makeLevel(), children: ['cabinet_run'] } as AnyNode
    const upper = { ...makeLevel(), id: 'level_upper', level: 1 } as AnyNode
    const cabinet = makeFloorNode({
      id: 'cabinet_run',
      type: 'cabinet',
      children: ['cabinet-module_child'],
    } as never)
    const child = makeFloorNode({
      id: 'cabinet-module_child',
      type: 'cabinet-module',
      parentId: cabinet.id,
    } as never)
    useScene.setState({
      nodes: nodesFor(lower, upper, cabinet, child),
      rootNodeIds: [lower.id, upper.id],
    })
    const place = (level: string, x: number) =>
      spatialGridManager.canPlaceOnFloor(level, [x, 0, 0], [1, 1, 1], [0, 0, 0]).conflictIds
    expect(place(lower.id, 0)).toEqual([cabinet.id])
    expect(place(upper.id, 0)).toEqual([])
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(child.id, { position: [5, 0, 0] }),
    )
    expect(place(lower.id, 5)).toEqual([cabinet.id])
    useScene.document.history.undo()
    expect(place(lower.id, 0)).toEqual([cabinet.id])
    useScene.document.history.redo()
    expect(place(lower.id, 5)).toEqual([cabinet.id])
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.reparentNode(cabinet.id, upper.id),
    )
    expect(place(lower.id, 5)).toEqual([])
    expect(place(upper.id, 5)).toEqual([cabinet.id])
  })

  test('a nested obstacle leaves its old storey with the moved container', () => {
    registerNode(
      makeDefinition('item', {
        floorPlaced: {
          collides: true,
          footprint: () => ({ dimensions: [1, 1, 1], rotation: [0, 0, 0] }),
        },
      }),
    )
    const lower = { ...makeLevel(), children: ['block_box'] } as AnyNode
    const upper = { ...makeLevel(), id: 'level_upper', level: 1 } as AnyNode
    const box = makeFloorNode({ id: 'block_box', type: 'block', children: ['item_test'] } as never)
    const child = makeFloorNode({ parentId: box.id })
    useScene.setState({
      nodes: nodesFor(lower, upper, box, child),
      rootNodeIds: [lower.id, upper.id],
    })
    const place = (level: string) =>
      spatialGridManager.canPlaceOnFloor(level, [0, 0, 0], [1, 1, 1], [0, 0, 0]).conflictIds
    expect(place(lower.id)).toEqual([child.id])
    expect(place(upper.id)).toEqual([])
    useScene.document.transact({ origin: 'remote', history: 'ignore' }, (tx) =>
      tx.reparentNode(box.id, upper.id),
    )
    expect(place(lower.id)).toEqual([])
    expect(place(upper.id)).toEqual([child.id])
  })

  test('unparented obstacles collide on the default level', () => {
    registerNode(
      makeDefinition('item', {
        floorPlaced: {
          collides: true,
          footprint: () => ({ dimensions: [1, 1, 1], rotation: [0, 0, 0] }),
        },
      }),
    )
    useScene.setState({
      nodes: nodesFor(makeFloorNode({ parentId: null })),
      rootNodeIds: ['item_test'],
    })
    expect(
      spatialGridManager.canPlaceOnFloor('default', [0, 0, 0], [1, 1, 1], [0, 0, 0]).conflictIds,
    ).toEqual(['item_test'])
  })

  test('floor drags reuse cell footprints and update the moved obstacle only', () => {
    let reads = 0
    registerNode(
      makeDefinition('item', {
        floorPlaced: {
          collides: true,
          footprint: () => {
            reads++
            return { dimensions: [1, 1, 1], rotation: [0, 0, 0] }
          },
        },
      }),
    )
    const items = Array.from({ length: 100 }, (_, i) =>
      makeFloorNode({ id: `item_${i}`, position: [i * 10, 0, 0] }),
    )
    useScene.setState({ nodes: nodesFor(makeLevel(), ...items) })
    const place = (x: number) =>
      spatialGridManager.canPlaceOnFloor(LEVEL_ID, [x, 0, 0], [1, 1, 1], [0, 0, 0])
    const scans = useScene.document.diagnostics.nodeEnumerations
    expect(place(0).conflictIds).toEqual(['item_0'])
    expect(reads).toBe(100)
    for (let i = 1; i <= 30; i++) expect(place(i * 10).conflictIds).toEqual([`item_${i}`])
    expect(reads).toBe(100)
    expect(useScene.document.diagnostics.nodeEnumerations).toBe(scans)
    useScene.getState().updateNode('item_0', { position: [-50, 0, 0] })
    expect(place(0).valid).toBe(true)
    expect(place(-50).conflictIds).toEqual(['item_0'])
    expect(reads).toBe(101)
  })

  test('canPlaceOnFloorFootprints accepts an L-shaped draft in the open corner gap', () => {
    const baseAsset = (makeFloorNode() as { asset: Record<string, unknown> }).asset
    registerNode(
      makeDefinition('item', {
        floorPlaced: {
          footprint: (node) => ({
            dimensions: (node as { asset: { dimensions: [number, number, number] } }).asset
              .dimensions,
            rotation: [0, (node as { rotation: [number, number, number] }).rotation[1] ?? 0, 0],
          }),
          collides: true,
        },
      }),
    )

    const level = makeLevel()
    const blocker = makeFloorNode({
      id: 'item_blocker',
      position: [0.85, 0, 0.85],
      asset: {
        ...baseAsset,
        id: 'asset_blocker',
        name: 'Blocker',
        src: 'asset:blocker',
        dimensions: [0.3, 1, 0.3],
      } as AnyNode extends { asset: infer T } ? T : never,
    })
    useScene.setState({ nodes: nodesFor(level, blocker) })

    const coarse = spatialGridManager.canPlaceOnFloor(LEVEL_ID, [0.5, 0, 0.5], [1, 1, 1], [0, 0, 0])
    const precise = spatialGridManager.canPlaceOnFloorFootprints(LEVEL_ID, [
      { position: [0.2, 0, 0.5], dimensions: [0.4, 1, 1], rotation: [0, 0, 0] },
      { position: [0.8, 0, 0.2], dimensions: [0.4, 1, 0.4], rotation: [0, 0, 0] },
    ])

    expect(coarse.valid).toBe(false)
    expect(coarse.conflictIds).toEqual(['item_blocker'])
    expect(precise.valid).toBe(true)
    expect(precise.conflictIds).toEqual([])
  })

  test('canPlaceOnFloorFootprints rejects overlapping draft footprints', () => {
    useScene.setState({ nodes: nodesFor(makeLevel()) })

    const result = spatialGridManager.canPlaceOnFloorFootprints(LEVEL_ID, [
      { position: [0, 0, 0], dimensions: [1, 1, 1], rotation: [0, 0, 0] },
      { position: [0.25, 0, 0], dimensions: [1, 1, 1], rotation: [0, 0, 0] },
    ])

    expect(result.valid).toBe(false)
    expect(result.conflictIds).toEqual([])
  })

  test('canPlaceOnFloorFootprints ignores descendants of an ignored composite node', () => {
    registerNode(
      makeDefinition('cabinet', {
        floorPlaced: {
          footprint: () => ({
            dimensions: [1, 1, 1],
            rotation: [0, 0, 0],
          }),
          collides: true,
        },
      }),
    )
    registerNode(
      makeDefinition('cabinet-module', {
        floorPlaced: {
          footprint: () => ({
            dimensions: [1, 1, 1],
            rotation: [0, 0, 0],
          }),
          collides: true,
        },
      }),
    )

    const level = makeLevel()
    const run = {
      id: 'cabinet_run',
      type: 'cabinet',
      object: 'node',
      parentId: LEVEL_ID,
      visible: true,
      metadata: {},
      children: ['cabinet-module_child'],
      position: [0, 0, 0],
      rotation: 0,
    } as unknown as AnyNode
    const module = {
      id: 'cabinet-module_child',
      type: 'cabinet-module',
      object: 'node',
      parentId: run.id,
      visible: true,
      metadata: {},
      children: [],
      position: [0, 0, 0],
      rotation: 0,
    } as unknown as AnyNode
    useScene.setState({ nodes: nodesFor(level, run, module) })

    const result = spatialGridManager.canPlaceOnFloorFootprints(
      LEVEL_ID,
      [{ position: [0, 0, 0], dimensions: [1, 1, 1], rotation: [0, 0, 0] }],
      [run.id],
    )

    expect(result.valid).toBe(true)
    expect(result.conflictIds).toEqual([])
  })

  test('returns 0 when applies returns false', () => {
    registerNode(
      makeDefinition('item', {
        floorPlaced: {
          footprint: () => ({ dimensions: [1, 1, 1], rotation: [0, 0, 0] }),
          applies: () => false,
        },
      }),
    )
    addSlab(
      [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ],
      0.4,
    )

    const level = makeLevel()
    const node = makeFloorNode()

    expect(
      getFloorPlacedElevation({
        node,
        nodes: nodesFor(level, node),
        position: [0, 0, 0],
        rotation: [0, 0, 0],
      }),
    ).toBe(0)
  })

  test('clamps non-finite slab elevation to 0', () => {
    registerNode(
      makeDefinition('item', {
        floorPlaced: {
          footprint: () => ({ dimensions: [1, 1, 1], rotation: [0, 0, 0] }),
        },
      }),
    )

    // A winning slab whose stored elevation is corrupt: the id must be present, or
    // the resolver takes the no-slab path and this asserts nothing.
    const original = spatialGridManager.getSlabSupportForItem
    spatialGridManager.getSlabSupportForItem = (() => ({
      elevation: Number.NaN,
      slabId: 'slab_corrupt',
    })) as typeof original

    try {
      const level = makeLevel()
      const node = makeFloorNode()

      expect(
        getFloorPlacedElevation({
          node,
          nodes: nodesFor(level, node),
          position: [0, 0, 0],
          rotation: [0, 0, 0],
        }),
      ).toBe(0)
    } finally {
      spatialGridManager.getSlabSupportForItem = original
    }
  })

  test('returns 0 for a non-level direct parent', () => {
    registerNode(
      makeDefinition('item', {
        floorPlaced: {
          footprint: () => ({ dimensions: [1, 1, 1], rotation: [0, 0, 0] }),
        },
      }),
    )
    addSlab(
      [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ],
      0.4,
    )

    const level = makeLevel()
    const shelf = {
      id: 'shelf_test',
      type: 'shelf',
      parentId: LEVEL_ID,
    } as unknown as AnyNode
    const node = makeFloorNode({ parentId: shelf.id })

    expect(
      getFloorPlacedElevation({
        node,
        nodes: nodesFor(level, shelf, node),
        position: [0, 0, 0],
        rotation: [0, 0, 0],
      }),
    ).toBe(0)
  })

  test('returns 0 when the declared parent is missing', () => {
    registerNode(
      makeDefinition('item', {
        floorPlaced: {
          footprint: () => ({ dimensions: [1, 1, 1], rotation: [0, 0, 0] }),
        },
      }),
    )
    addSlab(
      [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ],
      0.4,
    )

    const node = makeFloorNode({ parentId: 'missing_level' })

    expect(
      getFloorPlacedElevation({
        node,
        nodes: nodesFor(node),
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        levelId: LEVEL_ID,
      }),
    ).toBe(0)
  })

  test('uses the pending rotated footprint', () => {
    registerNode(
      makeDefinition('item', {
        floorPlaced: {
          footprint: (node) => ({
            dimensions: [4, 1, 1],
            rotation: (node as { rotation: [number, number, number] }).rotation,
          }),
        },
      }),
    )
    addSlab(
      [
        [-0.2, 1.2],
        [0.2, 1.2],
        [0.2, 1.8],
        [-0.2, 1.8],
      ],
      0.45,
    )

    const level = makeLevel()
    const node = makeFloorNode()

    expect(
      getFloorPlacedElevation({
        node,
        nodes: nodesFor(level, node),
        position: [0, 0, 0],
        rotation: [0, Math.PI / 2, 0],
      }),
    ).toBeCloseTo(0.45)
  })

  test('returns slab overlap elevation and stacks Y onto canonical position', () => {
    registerNode(
      makeDefinition('item', {
        floorPlaced: {
          footprint: (node) => ({
            dimensions: [1, 1, 1],
            rotation: (node as { rotation: [number, number, number] }).rotation,
          }),
        },
      }),
    )
    addSlab(
      [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ],
      0.35,
    )

    const level = makeLevel()
    const node = makeFloorNode()

    expect(
      getFloorPlacedElevation({
        node,
        nodes: nodesFor(level, node),
        position: [0, 0.1, 0],
        rotation: [0, 0, 0],
      }),
    ).toBeCloseTo(0.35)
    const stacked = getFloorStackedPosition({
      node,
      nodes: nodesFor(level, node),
      position: [0, 0.1, 0],
      rotation: [0, 0, 0],
    })
    expect(stacked[0]).toBe(0)
    expect(stacked[1]).toBeCloseTo(0.45)
    expect(stacked[2]).toBe(0)
  })

  test('takes the max elevation across composite footprints', () => {
    registerNode(
      makeDefinition('item', {
        floorPlaced: {
          footprints: () => [
            { position: [0, 0, 0], dimensions: [1, 1, 1], rotation: [0, 0, 0] },
            { position: [3, 0, 0], dimensions: [1, 1, 1], rotation: [0, 0, 0] },
          ],
        },
      }),
    )
    addSlab(
      [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ],
      0.2,
      'slab_low',
    )
    addSlab(
      [
        [2.5, -0.5],
        [3.5, -0.5],
        [3.5, 0.5],
        [2.5, 0.5],
      ],
      0.8,
      'slab_high',
    )

    const level = makeLevel()
    const node = makeFloorNode()

    expect(
      getFloorPlacedElevation({
        node,
        nodes: nodesFor(level, node),
        position: [0, 0, 0],
        rotation: [0, 0, 0],
      }),
    ).toBeCloseTo(0.8)
  })

  describe('terrain as the level base', () => {
    function registerItem(capabilities: Record<string, unknown> = {}) {
      registerNode(
        makeDefinition('item', {
          floorPlaced: {
            footprint: () => ({ dimensions: [1, 1, 1], rotation: [0, 0, 0] }),
            ...capabilities,
          },
        }),
      )
    }

    test('the no-winning-support fallback follows the ground', () => {
      registerItem()
      const level = makeLevel()
      const site = makeSite()
      const node = makeFloorNode()

      // No slab anywhere, so the node rests on the level base — the terrain.
      expect(
        getFloorPlacedElevation({
          node,
          nodes: nodesFor(site, level, node),
          position: ON_PLATEAU,
          rotation: [0, 0, 0],
        }),
      ).toBeCloseTo(PLATEAU_HEIGHT)

      // Off the plateau the same scene reports flat ground, so nothing moves.
      expect(
        getFloorPlacedElevation({
          node,
          nodes: nodesFor(site, level, node),
          position: [-3, 0, -3],
          rotation: [0, 0, 0],
        }),
      ).toBeCloseTo(0)
    })

    test('an elected slab still wins over the ground under it', () => {
      registerItem()
      addSlab(
        [
          [2, 2],
          [5, 2],
          [5, 5],
          [2, 5],
        ],
        0.35,
      )
      const level = makeLevel()
      const site = makeSite()
      const node = makeFloorNode()

      // A built floor is flat by definition — terrain does not compete with one.
      expect(
        getFloorPlacedElevation({
          node,
          nodes: nodesFor(site, level, node),
          position: ON_PLATEAU,
          rotation: [0, 0, 0],
        }),
      ).toBeCloseTo(0.35)
    })

    test('the ground sentinel host resolves to the ground, not to 0', () => {
      registerItem()
      // A deck overlapping the footprint above the pointer cap: the sentinel is
      // exactly what stops the election from lifting the node onto it, and before
      // terrain it meant "y = 0". Now it means "the ground under this node".
      addSlab(
        [
          [2, 2],
          [5, 2],
          [5, 5],
          [2, 5],
        ],
        1.2,
        'slab_deck',
      )
      const level = makeLevel()
      const site = makeSite()
      const node = makeFloorNode({ supportSlabId: GROUND_SUPPORT_ID } as Partial<AnyNode>)

      expect(
        getFloorPlacedElevation({
          node,
          nodes: nodesFor(site, level, node),
          position: ON_PLATEAU,
          rotation: [0, 0, 0],
        }),
      ).toBeCloseTo(PLATEAU_HEIGHT)
    })

    test('stacks the ground onto the canonical position', () => {
      registerItem()
      const level = makeLevel()
      const site = makeSite()
      const node = makeFloorNode()

      const stacked = getFloorStackedPosition({
        node,
        nodes: nodesFor(site, level, node),
        position: [3, 0.1, 3],
        rotation: [0, 0, 0],
      })
      expect(stacked[0]).toBe(3)
      expect(stacked[1]).toBeCloseTo(PLATEAU_HEIGHT + 0.1)
      expect(stacked[2]).toBe(3)
    })

    test('a composite footprint straddling a recess rests on the higher support', () => {
      registerNode(
        makeDefinition('item', {
          floorPlaced: {
            footprints: () => [
              { position: [3, 0, 3], dimensions: [1, 1, 1], rotation: [0, 0, 0] },
              { position: [-3, 0, -3], dimensions: [1, 1, 1], rotation: [0, 0, 0] },
            ],
          },
        }),
      )
      // A recess under one half only. Electing the base per footprint is what keeps
      // the node on the flat ground the other half sits on instead of sinking it.
      addSlab(
        [
          [2, 2],
          [5, 2],
          [5, 5],
          [2, 5],
        ],
        -0.3,
        'slab_recess',
      )
      const level = makeLevel()
      const node = makeFloorNode()

      // Without terrain: the bare-floor half wins at 0, not the recess at -0.3.
      expect(
        getFloorPlacedElevation({
          node,
          nodes: nodesFor(level, node),
          position: [0, 0, 0],
          rotation: [0, 0, 0],
        }),
      ).toBeCloseTo(0)

      // With terrain the ground under the node is the plateau, which still wins.
      expect(
        getFloorPlacedElevation({
          node,
          nodes: nodesFor(makeSite(), level, node),
          position: ON_PLATEAU,
          rotation: [0, 0, 0],
        }),
      ).toBeCloseTo(PLATEAU_HEIGHT)
    })

    test('the six no-op branches still return exactly 0 over terrain', () => {
      // The whole risk of this change: `0` in these branches means "do not touch
      // this node's Y", not "the ground is at 0". Substituting terrain here would
      // lift wall sconces off their walls and cabinet interiors out of their runs.
      const site = makeSite()
      const level = makeLevel()

      const atZero = (nodes: Record<string, AnyNode>, node: AnyNode, levelId?: string) =>
        getFloorPlacedElevation({
          node,
          nodes,
          position: ON_PLATEAU,
          rotation: [0, 0, 0],
          ...(levelId ? { levelId } : {}),
        })

      // 1. No floorPlaced capability.
      registerNode(makeDefinition('item'))
      const plain = makeFloorNode()
      expect(atZero(nodesFor(site, level, plain), plain)).toBe(0)

      // 2. `applies` opts out — the wall-mounted case.
      nodeRegistry._reset()
      registerItem({ applies: () => false })
      expect(atZero(nodesFor(site, level, plain), plain)).toBe(0)

      // 3. The declared parent is missing.
      nodeRegistry._reset()
      registerItem()
      const orphan = makeFloorNode({ parentId: 'missing_level' })
      expect(atZero(nodesFor(site, orphan), orphan)).toBe(0)

      // 4. A non-`level` parent — hosted by a shelf, not by the storey.
      const shelf = { id: 'shelf_test', type: 'shelf', parentId: LEVEL_ID } as unknown as AnyNode
      const shelved = makeFloorNode({ parentId: shelf.id })
      expect(atZero(nodesFor(site, level, shelf, shelved), shelved)).toBe(0)

      // 5. No parent and no levelId.
      const unparented = makeFloorNode({ parentId: null })
      expect(atZero(nodesFor(site, unparented), unparented)).toBe(0)

      // 6. An empty levelId string resolves to nothing.
      expect(atZero(nodesFor(site, unparented), unparented, '')).toBe(0)
    })
  })
})

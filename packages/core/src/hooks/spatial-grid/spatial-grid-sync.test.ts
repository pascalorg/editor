import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { encodeTerrainField } from '../../lib/terrain-codec'
import { applyHeightPatch, createTerrainField, flattenPatch } from '../../lib/terrain-field'
import { nodeRegistry, registerNode } from '../../registry'
import { registerEditRule } from '../../registry/edit-rules'
import type { AnyNodeDefinition } from '../../registry/types'
import {
  type AnyNode,
  type AnyNodeId,
  ItemNode,
  LevelNode,
  SlabNode,
  StairNode,
  WallNode,
  ZoneNode,
} from '../../schema'
import { elementBaseKind } from '../../schema/element-base-kinds'
import useLiveTerrain from '../../store/use-live-terrain'
import useScene, { clearSceneHistory } from '../../store/use-scene'
import { spatialGridManager } from './spatial-grid-manager'
import {
  BULK_SLAB_CHANGE_THRESHOLD,
  countBulkSlabChanges,
  initSpatialGridSync,
  markCoveringDependentsBelow,
  markLevelHeightDependents,
  markSlabChangeDependents,
  markTerrainSupportDependents,
} from './spatial-grid-sync'
import { GROUND_SUPPORT_ID } from './support-host-id'

/**
 * Time budgets are set on the reference machine, where this loop takes about 5 ms. A slower or
 * contended host (shared CI runners) scales a budget by how much slower it runs the same work,
 * measured right after the timed section.
 */
function budget(ms: number): number {
  const runs: number[] = []
  for (let r = 0; r < 5; r++) {
    const values = new Float64Array(4096)
    const started = performance.now()
    for (let i = 0; i < 8_000_000; i++) values[i & 4095] = Math.sqrt(values[i & 4095]! + i)
    runs.push(performance.now() - started)
  }
  return ms * Math.max(1, runs.sort((a, b) => a - b)[2]! / 5)
}

const SQUARE: Array<[number, number]> = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 4],
]

function makeLevel(id: string, ordinal: number, height: number, children: string[]): AnyNode {
  return {
    id,
    type: 'level',
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    children,
    level: ordinal,
    height,
  } as AnyNode
}

function makeChild(id: string, type: string, parentId: string): AnyNode {
  if (type === 'wall')
    return WallNode.parse({ id, parentId, start: [0, 1], end: [4, 1], thickness: 0.1 })
  if (type === 'stair') return StairNode.parse({ id, parentId })
  return {
    id,
    type,
    object: 'node',
    parentId,
    visible: true,
    metadata: {},
    children: [],
    start: [0, 1],
    end: [4, 1],
    thickness: 0.1,
    polygon: SQUARE,
    holes: [],
  } as unknown as AnyNode
}

function makeSlab(id: string, parentId: string, overrides: Partial<AnyNode> = {}): AnyNode {
  return {
    id,
    type: 'slab',
    shapeSource: { kind: 'native', recipeId: 'slab' },
    params: {},
    containedIn: parentId,
    object: 'node',
    parentId,
    visible: true,
    metadata: {},
    children: [],
    polygon: SQUARE,
    holes: [],
    holeMetadata: [],
    elevation: 0.05,
    thickness: 0.05,
    autoFromWalls: false,
    ...overrides,
  } as AnyNode
}

function nodesFor(...nodes: AnyNode[]): Record<AnyNodeId, AnyNode> {
  return Object.fromEntries(nodes.map((node) => [node.id, node])) as Record<AnyNodeId, AnyNode>
}

function dirtyIds(): string[] {
  return [...useScene.getState().dirtyNodes].sort()
}

describe('spatial-grid sync dirty rules (vertical model)', () => {
  let stopSync = () => {}

  // Two orphan levels sharing the legacy stack: level_0 (below) carries a
  // wall, ceiling, stair, fence, and zone; level_1 (above) carries a slab.
  const wall = makeChild('wall_a', 'wall', 'level_0')
  const ceiling = makeChild('ceiling_a', 'ceiling', 'level_0')
  const stair = makeChild('stair_a', 'stair', 'level_0')
  const fence = makeChild('fence_a', 'fence', 'level_0')
  const zone = makeChild('zone_a', 'zone', 'level_0')
  const upperSlab = makeSlab('slab_up', 'level_1', { elevation: 0, thickness: 0.3 })
  const level0 = makeLevel('level_0', 0, 2.5, [
    'wall_a',
    'ceiling_a',
    'stair_a',
    'fence_a',
    'zone_a',
  ])
  const level1 = makeLevel('level_1', 1, 2.5, ['slab_up'])

  function setScene(nodes: Record<AnyNodeId, AnyNode>) {
    useScene.setState({
      collections: {},
      dirtyNodes: new Set<AnyNodeId>(),
      nodes,
      readOnly: false,
      rootNodeIds: ['level_0', 'level_1'] as AnyNodeId[],
    } as never)
    clearSceneHistory()
  }

  beforeEach(() => {
    spatialGridManager.clear()
    setScene(nodesFor(level0, level1, wall, ceiling, stair, fence, zone, upperSlab))
    stopSync = initSpatialGridSync()
    useScene.setState({ dirtyNodes: new Set<AnyNodeId>() })
  })

  afterEach(() => {
    stopSync()
    stopSync = () => {}
  })

  test('a failed edit leaves no staged support in the grid', () => {
    const slab = SlabNode.parse({
      id: 'slab_test',
      parentId: level0.id,
      elevation: 1.25,
      polygon: [
        [20, 0],
        [25, 0],
        [25, 5],
        [20, 5],
      ],
    })
    const unregister = registerEditRule({
      id: 'test:reject-staged-slab',
      settle({ after }) {
        if (after[slab.id]) throw Error('failed after staging')
        return null
      },
    })
    try {
      expect(() =>
        useScene.transaction(() => {
          useScene.getState().updateNode(wall.id, { end: [5, 1] } as never)
          useScene.getState().createNode(slab, level0.id)
        }),
      ).toThrow('failed after staging')
      expect(useScene.getState().nodes[slab.id]).toBeUndefined()
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
      useScene.getState().updateNode(wall.id, { name: 'unchanged support' })
      expect(spatialGridManager.getSlabElevationAt(level0.id, 23, 3)).toBe(0)
      expect(
        spatialGridManager.getSlabSupportForItem(level0.id, [23, 0, 3], [0.2, 1, 0.2], [0, 0, 0])
          ?.slabId,
      ).not.toBe(slab.id)
    } finally {
      unregister()
    }
  })

  test('changing a level height marks its wall/stair/ceiling/fence children dirty', () => {
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        level_0: { ...level0, height: 3 } as AnyNode,
      } as never,
    })

    expect(dirtyIds()).toEqual(['ceiling_a', 'fence_a', 'stair_a', 'wall_a'])
  })

  test('a slab thickness change marks the walls and ceilings of the level below', () => {
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        slab_up: { ...upperSlab, thickness: 0.5 } as AnyNode,
      } as never,
    })

    expect(dirtyIds()).toEqual(['ceiling_a', 'wall_a'])
  })

  test('a slab recessed toggle marks the walls and ceilings of the level below', () => {
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        slab_up: { ...upperSlab, recessed: true } as AnyNode,
      } as never,
    })

    expect(dirtyIds()).toEqual(['ceiling_a', 'wall_a'])
  })

  test('creating a slab on the level above marks the level below, deleting it too', () => {
    const added = makeSlab('slab_new', 'level_1', { elevation: 0, thickness: 0.2 })
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        slab_new: added,
        level_1: { ...level1, children: ['slab_up', 'slab_new'] } as AnyNode,
      } as never,
    })
    expect(useScene.getState().dirtyNodes.has('wall_a' as AnyNodeId)).toBe(true)
    expect(useScene.getState().dirtyNodes.has('ceiling_a' as AnyNodeId)).toBe(true)

    useScene.setState({ dirtyNodes: new Set<AnyNodeId>() })
    const { slab_new: _gone, ...rest } = useScene.getState().nodes as Record<string, AnyNode>
    useScene.setState({
      nodes: { ...rest, level_1: { ...level1, children: ['slab_up'] } as AnyNode } as never,
    })
    expect(useScene.getState().dirtyNodes.has('wall_a' as AnyNodeId)).toBe(true)
    expect(useScene.getState().dirtyNodes.has('ceiling_a' as AnyNodeId)).toBe(true)
  })
})

describe('spatial-grid sync dirty rules (room boundaries)', () => {
  let stopSync = () => {}
  const walls = ['wall_r1', 'wall_r2', 'wall_r3'].map((id) => makeChild(id, 'wall', 'level_r'))
  const room = {
    ...makeChild('zone_r', 'zone', 'level_r'),
    boundaryWallIds: ['wall_r1', 'wall_r2'],
  } as unknown as AnyNode
  const level = makeLevel('level_r', 0, 2.5, ['wall_r1', 'wall_r2', 'wall_r3', 'zone_r'])

  beforeEach(() => {
    spatialGridManager.clear()
    useScene.setState({
      collections: {},
      dirtyNodes: new Set<AnyNodeId>(),
      nodes: nodesFor(level, ...walls, room),
      readOnly: false,
      rootNodeIds: ['level_r'] as AnyNodeId[],
    } as never)
    clearSceneHistory()
    stopSync = initSpatialGridSync()
    useScene.setState({ dirtyNodes: new Set<AnyNodeId>() })
  })
  afterEach(() => {
    stopSync()
    stopSync = () => {}
  })
  const update = (patch: Record<string, unknown>) =>
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        zone_r: { ...useScene.getState().nodes['zone_r' as AnyNodeId], ...patch } as AnyNode,
      } as never,
    })

  test('a room that only re-lists its walls dirties the walls joining or leaving it', () => {
    update({ boundaryWallIds: ['wall_r2', 'wall_r3'] })
    expect(dirtyIds()).toEqual(['wall_r1', 'wall_r3'])
    useScene.setState({ dirtyNodes: new Set<AnyNodeId>() })
    // The same walls in a new list: nothing about any wall changed.
    update({ boundaryWallIds: ['wall_r3', 'wall_r2'] })
    expect(dirtyIds()).toEqual([])
  })

  test.each([
    [
      'holes',
      {
        holes: [
          [
            [1, 1],
            [2, 1],
            [2, 2],
            [1, 2],
          ],
        ],
      },
    ],
    ['spaceRole', { spaceRole: 'room' }],
  ])('a room %s change still rebuilds its existing boundary walls', (_field, patch) => {
    update(patch as Record<string, unknown>)
    expect(dirtyIds()).toEqual(['wall_r1', 'wall_r2', 'wall_r3'])
  })

  test('moving a room between levels rebuilds walls on both levels', () => {
    const otherWall = makeChild('wall_other', 'wall', 'level_other')
    const otherLevel = makeLevel('level_other', 1, 2.5, ['wall_other'])
    useScene.setState({
      nodes: { ...useScene.getState().nodes, ...nodesFor(otherLevel, otherWall) },
    })
    useScene.setState({ dirtyNodes: new Set<AnyNodeId>() })
    update({ parentId: 'level_other' })
    expect(dirtyIds()).toEqual(['wall_other', 'wall_r1', 'wall_r2', 'wall_r3'])
  })

  test('a room whose shape changes still dirties its boundary and the walls it touches', () => {
    update({
      polygon: [
        [0, 0],
        [5, 0],
        [5, 4],
        [0, 4],
      ],
    })
    expect(dirtyIds()).toEqual(['wall_r1', 'wall_r2', 'wall_r3'])
  })

  test('a kind of a plugin that bounds rooms is asked as a wall or a room separator is', () => {
    const restore = nodeRegistry._snapshot()
    const line = {
      start: z.tuple([z.number(), z.number()]),
      end: z.tuple([z.number(), z.number()]),
    }
    const kind = (type: string, capabilities: object) =>
      registerNode({
        kind: type,
        schemaVersion: 1,
        schema: z.object({ id: z.string(), type: z.literal(type), ...line }),
        category: 'structure',
        defaults: () => ({}),
        capabilities,
      } as unknown as AnyNodeDefinition)
    kind('screen', { boundsRooms: 'body' })
    kind('threshold', { boundsRooms: 'line', grid: { changes: { room: ['end'] } } })
    const boundary = (id: string, type: string, z: number) =>
      ({
        ...makeChild(id, type, 'level_r'),
        containedIn: 'level_r',
        start: [0, z],
        end: [4, z],
      }) as unknown as AnyNode
    const screens = [
      boundary('wall_screen_near', 'screen', 4),
      boundary('wall_screen_far', 'screen', 40),
    ]
    const threshold = boundary('threshold_a', 'threshold', 2)
    const set = (nodes: Record<string, AnyNode>) => {
      useScene.setState({ nodes: { ...useScene.getState().nodes, ...nodes } })
      const dirty = dirtyIds().filter((id) => id.startsWith('wall_screen'))
      useScene.setState({ dirtyNodes: new Set<AnyNodeId>() })
      return dirty
    }
    try {
      const children = [
        ...(level as LevelNode).children,
        'wall_screen_near',
        'wall_screen_far',
        threshold.id,
      ]
      set(nodesFor({ ...level, children } as AnyNode, ...screens, threshold))
      const zone = useScene.getState().nodes['zone_r' as AnyNodeId]!
      const listed = {
        ...zone,
        boundaryWallIds: ['wall_r1', 'wall_r2', 'wall_screen_far'],
      } as AnyNode
      expect(set(nodesFor(listed))).toEqual(['wall_screen_far'])
      // In another shape: those listed, and what the outline touches.
      const unlisted = { ...zone, polygon: SQUARE.map(([x, z]) => [x * 1.25, z]) } as AnyNode
      expect(set(nodesFor(unlisted))).toEqual(['wall_screen_far', 'wall_screen_near'])
      expect(set(nodesFor({ ...threshold, end: [3, 2] } as unknown as AnyNode))).toEqual([
        'wall_screen_far',
        'wall_screen_near',
      ])
    } finally {
      restore()
    }
  })
})

describe('spatial-grid sync dirty rules (deck-attached stairs)', () => {
  let stopSync = () => {}

  const deck = makeSlab('slab_deck', 'level_0', { elevation: 1.25, thickness: 0.05 })
  const attachedStair = {
    ...makeChild('stair_deck', 'stair', 'level_0'),
    deckSlabId: 'slab_deck',
  } as AnyNode
  const otherStair = makeChild('stair_other', 'stair', 'level_0')
  const deckLevel = makeLevel('level_0', 0, 2.5, ['slab_deck', 'stair_deck', 'stair_other'])

  beforeEach(() => {
    spatialGridManager.clear()
    useScene.setState({
      collections: {},
      dirtyNodes: new Set<AnyNodeId>(),
      nodes: nodesFor(deckLevel, deck, attachedStair, otherStair),
      readOnly: false,
      rootNodeIds: ['level_0'] as AnyNodeId[],
    } as never)
    clearSceneHistory()
    stopSync = initSpatialGridSync()
    useScene.setState({ dirtyNodes: new Set<AnyNodeId>() })
  })

  afterEach(() => {
    stopSync()
    stopSync = () => {}
  })

  test('changing a deck elevation marks its attached stair dirty, not other stairs', () => {
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        slab_deck: { ...deck, elevation: 1.6 } as AnyNode,
      } as never,
    })

    expect(useScene.getState().dirtyNodes.has('stair_deck' as AnyNodeId)).toBe(true)
    expect(useScene.getState().dirtyNodes.has('stair_other' as AnyNodeId)).toBe(false)
  })

  test('a deck polygon-only change leaves the attached stair alone', () => {
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        slab_deck: {
          ...deck,
          polygon: [
            [0, 0],
            [5, 0],
            [5, 5],
            [0, 5],
          ],
        } as AnyNode,
      } as never,
    })

    expect(useScene.getState().dirtyNodes.has('stair_deck' as AnyNodeId)).toBe(false)
  })
})

describe('sync dirty helpers (pure)', () => {
  const collect = () => {
    const marked: string[] = []
    return { marked, markDirty: (id: AnyNodeId) => marked.push(id) }
  }

  test('markLevelHeightDependents marks only wall/stair/ceiling/fence children', () => {
    const level = makeLevel('level_0', 0, 2.5, [
      'wall_a',
      'stair_a',
      'ceiling_a',
      'fence_a',
      'zone_a',
      'missing',
    ])
    const nodes = nodesFor(
      level,
      makeChild('wall_a', 'wall', 'level_0'),
      makeChild('stair_a', 'stair', 'level_0'),
      makeChild('ceiling_a', 'ceiling', 'level_0'),
      makeChild('fence_a', 'fence', 'level_0'),
      makeChild('zone_a', 'zone', 'level_0'),
    )

    const { marked, markDirty } = collect()
    markLevelHeightDependents(level as never, nodes, markDirty)
    expect(marked.sort()).toEqual(['ceiling_a', 'fence_a', 'stair_a', 'wall_a'])
  })

  test('markCoveringDependentsBelow marks walls and ceilings of the level below only', () => {
    const nodes = nodesFor(
      makeLevel('level_0', 0, 2.5, ['wall_a', 'ceiling_a', 'zone_a']),
      makeLevel('level_1', 1, 2.5, []),
      makeChild('wall_a', 'wall', 'level_0'),
      makeChild('ceiling_a', 'ceiling', 'level_0'),
      makeChild('zone_a', 'zone', 'level_0'),
    )

    const { marked, markDirty } = collect()
    markCoveringDependentsBelow('level_1', nodes, markDirty)
    expect(marked.sort()).toEqual(['ceiling_a', 'wall_a'])
  })

  test('a floor marks the ceilings of its own level, which hang under the plane it carries', () => {
    const nodes = nodesFor(
      makeLevel('level_0', 0, 2.5, ['slab_a', 'ceiling_a']),
      makeSlab('slab_a', 'level_0', { plateRole: 'base' }),
      makeChild('ceiling_a', 'ceiling', 'level_0'),
    )

    const { marked, markDirty } = collect()
    markCoveringDependentsBelow('level_0', nodes, markDirty)
    expect(marked).toEqual(['ceiling_a'])
  })

  test('a base plate given another floor height marks the ceilings of its level', () => {
    const plate = makeSlab('slab_a', 'level_0', { plateRole: 'base' })
    const raised = { ...plate, floorHeight: 0.3 } as AnyNode
    const nodes = nodesFor(
      makeLevel('level_0', 0, 2.5, ['slab_a', 'ceiling_a']),
      raised,
      makeChild('ceiling_a', 'ceiling', 'level_0'),
    )

    const { marked, markDirty } = collect()
    markSlabChangeDependents(plate as never, raised as never, nodes, markDirty)
    expect(marked).toEqual(['ceiling_a'])
  })

  test('markCoveringDependentsBelow is a no-op for the lowest level', () => {
    const nodes = nodesFor(
      makeLevel('level_0', 0, 2.5, ['wall_a']),
      makeChild('wall_a', 'wall', 'level_0'),
    )

    const { marked, markDirty } = collect()
    markCoveringDependentsBelow('level_0', nodes, markDirty)
    expect(marked).toEqual([])
  })

  test('markSlabChangeDependents covers top, deck, and underside consumers', () => {
    const previous = makeSlab('slab_a', 'level_1', { elevation: 0.2, thickness: 0.2 })
    const next = { ...previous, elevation: 0.4, thickness: 0.4 } as AnyNode
    const sameLevelWall = makeChild('wall_same', 'wall', 'level_1')
    const attachedStair = {
      ...makeChild('stair_a', 'stair', 'level_1'),
      deckSlabId: 'slab_a',
    } as AnyNode
    const belowWall = makeChild('wall_below', 'wall', 'level_0')
    const belowCeiling = makeChild('ceiling_below', 'ceiling', 'level_0')
    const nodes = nodesFor(
      makeLevel('level_0', 0, 2.5, ['wall_below', 'ceiling_below']),
      makeLevel('level_1', 1, 2.5, ['slab_a', 'wall_same', 'stair_a']),
      next,
      sameLevelWall,
      attachedStair,
      belowWall,
      belowCeiling,
    )

    const { marked, markDirty } = collect()
    markSlabChangeDependents(previous as never, next as never, nodes, markDirty)

    expect([...new Set(marked)].sort()).toEqual([
      'ceiling_below',
      'stair_a',
      'wall_below',
      'wall_same',
    ])
  })
})

// The sculpt-desync rule. Nothing else in this file gates on a *node's* support
// being terrain, so these are the tests that keep a stroke from silently leaving
// the scene standing at the height the ground used to be.
describe('spatial-grid sync dirty rules (terrain support)', () => {
  const PLATEAU_HEIGHT = 2.5

  /** Ground that is a 2.5 m plateau over x,z ∈ [2,5] and flat at the datum elsewhere. */
  function terrainData() {
    const base = createTerrainField({ cols: 17, rows: 17, spacing: 1, origin: [-8, -8] })
    const patch = flattenPatch(base, { minX: 2, minZ: 2, maxX: 5, maxZ: 5 }, PLATEAU_HEIGHT)
    return encodeTerrainField(applyHeightPatch(base, patch as never))
  }

  function makeSite(overrides: Record<string, unknown> = {}): AnyNode {
    return {
      id: 'site_test',
      type: 'site',
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      children: [],
      ...overrides,
    } as unknown as AnyNode
  }

  function makeFloorNode(id: string, parentId: string, position: [number, number, number]) {
    return {
      id,
      type: 'column',
      shapeSource: { kind: 'native', recipeId: 'column' },
      params: {},
      containedIn: parentId.startsWith('level_') ? parentId : 'level_0',
      ...(!parentId.startsWith('level_') ? { partOf: { assemblyId: parentId, partId: id } } : {}),
      object: 'node',
      parentId,
      visible: true,
      metadata: {},
      children: [],
      position,
      rotation: 0,
    } as unknown as AnyNode
  }

  function registerFloorPlaced(kind: string) {
    registerNode({
      kind,
      schemaVersion: elementBaseKind(kind)?.version ?? 1,
      ...(elementBaseKind(kind) ? { elementBase: true as const } : {}),
      schema: z.object({ type: z.literal(kind) }) as never,
      category: 'structure',
      defaults: () => ({}) as never,
      capabilities: { floorPlaced: { footprint: () => ({ dimensions: [0.3, 2.5, 0.3] }) } },
    } as unknown as AnyNodeDefinition)
  }

  let stopSync = () => {}

  function startWith(nodes: Record<AnyNodeId, AnyNode>, rootNodeIds: string[]) {
    spatialGridManager.clear()
    useScene.setState({
      collections: {},
      dirtyNodes: new Set<AnyNodeId>(),
      nodes,
      readOnly: false,
      rootNodeIds: rootNodeIds as AnyNodeId[],
    } as never)
    clearSceneHistory()
    stopSync = initSpatialGridSync()
    useScene.setState({ dirtyNodes: new Set<AnyNodeId>() })
  }

  beforeEach(() => {
    nodeRegistry._reset()
    registerFloorPlaced('column')
    useLiveTerrain.getState().endAll()
  })

  afterEach(() => {
    stopSync()
    stopSync = () => {}
    useLiveTerrain.getState().endAll()
    nodeRegistry._reset()
  })

  test('a sculpt stroke marks the nodes standing on the ground it moved', () => {
    const level = makeLevel('level_0', 0, 2.5, ['column_a'])
    const column = makeFloorNode('column_a', 'level_0', [3, 0, 3])
    const site = makeSite()
    startWith(nodesFor(level, column, site), ['level_0', 'site_test'])

    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        site_test: makeSite({ terrain: terrainData() }),
      } as never,
    })

    expect(useScene.getState().dirtyNodes.has('column_a' as AnyNodeId)).toBe(true)
  })

  test('live dabs re-elevate dependents without writing the scene graph', () => {
    const level = makeLevel('level_0', 0, 2.5, ['column_a'])
    const column = makeFloorNode('column_a', 'level_0', [3, 0, 3])
    const site = makeSite()
    startWith(nodesFor(level, column, site), ['level_0', 'site_test'])
    const nodesBeforeStroke = useScene.getState().nodes

    const base = createTerrainField({ cols: 17, rows: 17, spacing: 1, origin: [-8, -8] })
    const patch = flattenPatch(base, { minX: 2, minZ: 2, maxX: 5, maxZ: 5 }, PLATEAU_HEIGHT)
    const live = applyHeightPatch(base, patch as never)
    useLiveTerrain.getState().begin(site.id, base)
    useScene.setState({ dirtyNodes: new Set<AnyNodeId>() })

    useLiveTerrain.getState().advance(site.id, live, patch as never)

    expect(useScene.getState().nodes).toBe(nodesBeforeStroke)
    expect(dirtyIds()).toEqual(['column_a'])

    useScene.setState({ dirtyNodes: new Set<AnyNodeId>() })
    useLiveTerrain.getState().end(site.id)
    expect(dirtyIds()).toEqual(['column_a'])
  })

  test('clearing the terrain marks them too, so they come back down with the ground', () => {
    const level = makeLevel('level_0', 0, 2.5, ['column_a'])
    const column = makeFloorNode('column_a', 'level_0', [3, 0, 3])
    startWith(nodesFor(level, column, makeSite({ terrain: terrainData() })), [
      'level_0',
      'site_test',
    ])

    useScene.setState({
      nodes: { ...useScene.getState().nodes, site_test: makeSite() } as never,
    })

    expect(useScene.getState().dirtyNodes.has('column_a' as AnyNodeId)).toBe(true)
  })

  test('a site edit that leaves the terrain object alone marks nothing', () => {
    const level = makeLevel('level_0', 0, 2.5, ['column_a'])
    const column = makeFloorNode('column_a', 'level_0', [3, 0, 3])
    const terrain = terrainData()
    startWith(nodesFor(level, column, makeSite({ terrain })), ['level_0', 'site_test'])

    // Same `terrain` object, different polygon — renaming a lot or reshaping its
    // boundary must not re-elevate the whole scene every keystroke.
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        site_test: makeSite({ terrain, polygon: { type: 'polygon', points: SQUARE } }),
      } as never,
    })

    expect(dirtyIds()).toEqual([])
  })

  test('only storeys at grade follow the ground', () => {
    // level_1 sits a storey up on level_0, so its floor is not the datum: its
    // contents have a real slab under them and must not be draped.
    const ground = makeLevel('level_0', 0, 2.5, ['column_ground'])
    const upper = makeLevel('level_1', 1, 2.5, ['column_upper'])
    const building = {
      id: 'building_a',
      type: 'building',
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      children: ['level_0', 'level_1'],
      position: [0, 0, 0],
      rotation: [0, 0, 0],
    } as unknown as AnyNode
    const groundColumn = makeFloorNode('column_ground', 'level_0', [3, 0, 3])
    const upperColumn = makeFloorNode('column_upper', 'level_1', [3, 0, 3])
    startWith(
      nodesFor(
        building,
        { ...ground, parentId: 'building_a' } as AnyNode,
        { ...upper, parentId: 'building_a' } as AnyNode,
        groundColumn,
        upperColumn,
        makeSite(),
      ),
      ['building_a', 'site_test'],
    )

    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        site_test: makeSite({ terrain: terrainData() }),
      } as never,
    })

    expect(dirtyIds()).toEqual(['column_ground'])
  })

  test('markTerrainSupportDependents skips nodes hosted on another node', () => {
    // A column parented to another column inherits Y from that group; lifting it
    // here would double-count the ground under its host.
    const level = makeLevel('level_0', 0, 2.5, ['column_host'])
    const host = makeFloorNode('column_host', 'level_0', [3, 0, 3])
    const hosted = makeFloorNode('column_hosted', 'column_host', [0, 0, 0])
    const nodes = nodesFor(level, host, hosted)

    const marked: string[] = []
    markTerrainSupportDependents(nodes, (id) => marked.push(id))

    expect(marked).toEqual(['column_host'])
  })

  test('terrain changes rebuild a deck room’s plate without plugin tags', () => {
    const room = ZoneNode.parse({
      id: 'zone_deck',
      name: 'Deck',
      polygon: SQUARE,
      roomType: 'deck',
    })
    const deck = SlabNode.parse({
      id: 'slab_deck',
      parentId: 'level_0',
      polygon: SQUARE,
      zoneIds: [room.id],
      plateRole: 'sunken',
    })
    const level = makeLevel('level_0', 0, 2.5, [deck.id, room.id])
    const marked: string[] = []
    markTerrainSupportDependents(nodesFor(level, room, deck), (id) => marked.push(id))
    expect(marked).toContain(deck.id)
  })

  test('markTerrainSupportDependents includes ground-hosted and terrain-fill structures', () => {
    const level = makeLevel('level_0', 0, 2.5, [
      'wall_ground',
      'wall_fill',
      'wall_other',
      'slab_fill',
      'slab_other',
      'column_a',
    ])
    const nodes = nodesFor(
      level,
      {
        ...makeChild('wall_ground', 'wall', 'level_0'),
        supportSlabId: GROUND_SUPPORT_ID,
      } as AnyNode,
      {
        ...makeChild('wall_fill', 'wall', 'level_0'),
        fillToTerrain: true,
      } as AnyNode,
      makeChild('wall_other', 'wall', 'level_0'),
      makeSlab('slab_fill', 'level_0', { fillToTerrain: true } as Partial<AnyNode>),
      makeSlab('slab_other', 'level_0'),
      makeFloorNode('column_a', 'level_0', [3, 0, 3]),
    )

    const marked: string[] = []
    markTerrainSupportDependents(nodes, (id) => marked.push(id))

    expect(marked).toEqual(['wall_ground', 'wall_fill', 'slab_fill', 'column_a'])
  })
})

describe('temporal writes update slab support dependencies', () => {
  let stop = () => {}
  let restore = () => {}
  beforeEach(() => {
    restore = nodeRegistry._snapshot()
    nodeRegistry._register({
      kind: 'item',
      schemaVersion: 1,
      schema: ItemNode,
      capabilities: {
        floorPlaced: { footprint: () => ({ dimensions: [0.2, 1, 0.2], rotation: [0, 0, 0] }) },
      },
    } as never)
    spatialGridManager.clear()
  })
  afterEach(() => {
    stop()
    restore()
    spatialGridManager.clear()
    clearSceneHistory()
  })

  test('undo/redo of wall thickness re-elevates an unchanged item on the former rendered slab band', async () => {
    const level = LevelNode.parse({ id: 'level_band_history' })
    const wall = WallNode.parse({
      id: 'wall_band_history',
      parentId: level.id,
      start: [4, 0],
      end: [4, 4],
      thickness: 0.8,
    })
    const slab = SlabNode.parse({
      parentId: level.id,
      polygon: SQUARE,
      elevation: 0.4,
      thickness: 0.4,
    })
    const item = ItemNode.parse({
      parentId: level.id,
      position: [4.45, 0, 2],
      asset: {
        id: 'test',
        name: 'test',
        category: 'test',
        thumbnail: '',
        src: '/test.glb',
        dimensions: [0.2, 1, 0.2],
      },
    })
    const remote = { ...item, id: 'item_remote_band', position: [20, 0, 20] } as AnyNode
    const interior = { ...item, id: 'item_interior_band', position: [2, 0, 2] } as AnyNode
    const interiorWall = WallNode.parse({
      id: 'wall_interior_band',
      parentId: level.id,
      start: [1, 1],
      end: [2, 1],
    })
    const upper = LevelNode.parse({ id: 'level_other_band', level: 1 })
    const upperItem = { ...item, id: 'item_upper_band', parentId: upper.id } as AnyNode
    const upperWall = {
      ...wall,
      id: 'wall_upper_band',
      parentId: upper.id,
      containedIn: upper.id,
    } as AnyNode
    const upperSlab = {
      ...slab,
      id: 'slab_upper_band',
      parentId: upper.id,
      containedIn: upper.id,
    } as AnyNode
    useScene.setState({
      nodes: nodesFor(
        level,
        wall,
        slab,
        item,
        remote,
        interior,
        interiorWall,
        upper,
        upperItem,
        upperWall,
        upperSlab,
      ),
      dirtyNodes: new Set(),
      readOnly: false,
    })
    clearSceneHistory()
    stop = initSpatialGridSync()
    const elevation = () =>
      spatialGridManager.getSlabSupportForItem(level.id, item.position, [0.2, 1, 0.2], [0, 0, 0])
        .elevation
    expect(elevation()).toBeCloseTo(0.4)
    useScene.setState({
      nodes: { ...useScene.getState().nodes, [wall.id]: { ...wall, thickness: 0.1 } },
    })
    expect(elevation()).toBe(0)
    expect(useScene.getState().dirtyNodes.has(item.id)).toBe(true)
    for (const [jump, expected] of [
      [useScene.temporal.getState().undo, 0.4],
      [useScene.temporal.getState().redo, 0],
    ] as const) {
      useScene.getState().dirtyNodes.clear()
      jump()
      // The support subscription runs on the write, before the temporal microtask.
      expect(useScene.getState().dirtyNodes.has(item.id)).toBe(true)
      expect(elevation()).toBeCloseTo(expected)
      await Promise.resolve()
      expect(useScene.getState().nodes[item.id]).toEqual(item)
      expect(useScene.getState().nodes[slab.id]).toEqual(slab)
      for (const unaffected of [
        remote,
        interior,
        interiorWall,
        upper,
        upperItem,
        upperWall,
        upperSlab,
      ]) {
        expect(useScene.getState().dirtyNodes.has(unaffected.id)).toBe(false)
      }
    }
  })

  test("a room's floor script laid, rebuilt or removed re-elevates what stands in the room", () => {
    const level = LevelNode.parse({ id: 'level_finish' })
    const zone = {
      id: 'zone_finish',
      type: 'zone',
      object: 'node',
      parentId: level.id,
      visible: true,
      metadata: {},
      name: 'Living room',
      polygon: SQUARE,
      holes: [],
    } as unknown as AnyNode & { floor?: unknown }
    const rug = ItemNode.parse({
      parentId: level.id,
      position: [2, 0, 2],
      asset: {
        id: 'rug',
        name: 'Rug',
        category: 'rug',
        thumbnail: '',
        src: '/rug.glb',
        dimensions: [0.2, 1, 0.2],
      },
    })
    const elsewhere = { ...rug, id: 'item_elsewhere', position: [20, 0, 20] } as AnyNode
    useScene.setState({
      nodes: nodesFor(level, zone, rug, elsewhere),
      dirtyNodes: new Set(),
      readOnly: false,
    })
    stop = initSpatialGridSync()
    const script = (height: number) => ({
      kind: 'script',
      script: 'a'.repeat(64),
      artifact: 'b'.repeat(64),
      inputs: 'test',
      manifest: { triangles: 2, bounds: { min: [0, 0, 0], max: [4, height, 4] } },
    })
    for (const floor of [{ script: script(0.018) }, { script: script(0.012) }, {}]) {
      useScene.getState().dirtyNodes.clear()
      const current = useScene.getState().nodes[zone.id]!
      useScene.setState({
        nodes: { ...useScene.getState().nodes, [zone.id]: { ...current, floor } as AnyNode },
      })
      expect(useScene.getState().dirtyNodes.has(rug.id)).toBe(true)
      expect(useScene.getState().dirtyNodes.has(elsewhere.id)).toBe(false)
    }
  })

  test("a slab's surface script laid, rebuilt or removed re-elevates what stands on it", () => {
    const level = LevelNode.parse({ id: 'level_surface' })
    const terrace = makeSlab('slab_surface', level.id)
    const chair = ItemNode.parse({
      parentId: level.id,
      position: [2, 0, 2],
      asset: {
        id: 'chair',
        name: 'Chair',
        category: 'chair',
        thumbnail: '',
        src: '/chair.glb',
        dimensions: [0.2, 1, 0.2],
      },
    })
    const elsewhere = { ...chair, id: 'item_elsewhere', position: [20, 0, 20] } as AnyNode
    useScene.setState({
      nodes: nodesFor(level, terrace, chair, elsewhere),
      dirtyNodes: new Set(),
      readOnly: false,
    })
    stop = initSpatialGridSync()
    const script = (height: number) => ({
      kind: 'script',
      script: 'a'.repeat(64),
      artifact: 'b'.repeat(64),
      inputs: 'test',
      manifest: { triangles: 2, bounds: { min: [0, 0, 0], max: [4, height, 4] } },
    })
    for (const surfaceScript of [script(0.025), script(0.02), undefined]) {
      useScene.getState().dirtyNodes.clear()
      const current = useScene.getState().nodes[terrace.id]!
      useScene.setState({
        nodes: {
          ...useScene.getState().nodes,
          [terrace.id]: { ...current, surfaceScript } as AnyNode,
        },
      })
      expect(useScene.getState().dirtyNodes.has(chair.id)).toBe(true)
      expect(useScene.getState().dirtyNodes.has(elsewhere.id)).toBe(false)
    }
  })

  test('slab reparent and undo mark covering dependents of and below both parent levels', async () => {
    const levels = [0, 1, 2, 3].map((ordinal) =>
      makeLevel(`level_${ordinal}`, ordinal, 2.5, [
        `wall_covering_${ordinal}`,
        `ceiling_covering_${ordinal}`,
        ...(ordinal === 2 ? ['slab_reparent'] : []),
      ]),
    )
    const consumers = levels.flatMap((level, ordinal) => [
      {
        ...makeChild(`wall_covering_${ordinal}`, 'wall', level.id),
        start: [20, 0],
        end: [24, 0],
      } as AnyNode,
      makeChild(`ceiling_covering_${ordinal}`, 'ceiling', level.id),
    ])
    const slab = makeSlab('slab_reparent', 'level_2')
    useScene.setState({
      nodes: nodesFor(...levels, ...consumers, slab),
      rootNodeIds: levels.map((level) => level.id),
      installedPlugins: [],
      dirtyNodes: new Set(),
      readOnly: false,
    })
    clearSceneHistory()
    stop = initSpatialGridSync()
    const coveringDirtyIds = () => dirtyIds().filter((id) => id.includes('_covering_'))
    const expected = [
      'ceiling_covering_1',
      'ceiling_covering_2',
      'ceiling_covering_3',
      'wall_covering_1',
      'wall_covering_2',
    ]
    useScene.getState().dirtyNodes.clear()
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        [slab.id]: { ...slab, parentId: 'level_3', containedIn: 'level_3' } as AnyNode,
        level_2: { ...levels[2]!, children: ['wall_covering_2', 'ceiling_covering_2'] } as AnyNode,
        level_3: {
          ...levels[3]!,
          children: ['wall_covering_3', 'ceiling_covering_3', slab.id],
        } as AnyNode,
      },
    })
    await Promise.resolve()
    expect(coveringDirtyIds()).toEqual(expected)

    useScene.getState().dirtyNodes.clear()
    useScene.temporal.getState().undo()
    await Promise.resolve()
    expect(useScene.getState().nodes[slab.id]?.parentId).toBe('level_2')
    expect(coveringDirtyIds()).toEqual(expected)
  })

  test('a slab that changes level supports its new level only', () => {
    const slab = makeSlab('slab_moved', 'level_0', { elevation: 0.6 } as Partial<AnyNode>)
    useScene.setState({
      nodes: nodesFor(
        makeLevel('level_0', 0, 2.5, [slab.id]),
        makeLevel('level_1', 1, 2.5, []),
        slab,
      ),
      rootNodeIds: ['level_0', 'level_1'] as AnyNodeId[],
      installedPlugins: [],
      dirtyNodes: new Set(),
      readOnly: false,
    })
    spatialGridManager.clear()
    stop = initSpatialGridSync()
    const tops = () =>
      ['level_0', 'level_1'].map((level) => spatialGridManager.getSlabElevationAt(level, 2, 2))
    expect(tops()).toEqual([0.6, 0])

    useScene.setState({
      nodes: nodesFor(makeLevel('level_0', 0, 2.5, []), makeLevel('level_1', 1, 2.5, [slab.id]), {
        ...slab,
        parentId: 'level_1',
        containedIn: 'level_1',
      } as AnyNode),
    })
    expect(tops()).toEqual([0, 0.6])
  })

  test('slab elevation and level height subscribers fire during real temporal restoration', async () => {
    const level = LevelNode.parse({
      id: 'level_vertical_history',
      children: ['wall_vertical_history'],
    })
    const wall = WallNode.parse({
      id: 'wall_vertical_history',
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
    })
    const slab = SlabNode.parse({
      parentId: level.id,
      polygon: SQUARE,
      elevation: 1,
      thickness: 0.1,
    })
    const item = ItemNode.parse({
      parentId: level.id,
      position: [2, 0, 2],
      asset: { id: 'test', name: 'test', category: 'test', thumbnail: '', src: '/test.glb' },
    })
    useScene.setState({
      nodes: nodesFor(level, wall, slab, item),
      dirtyNodes: new Set(),
      readOnly: false,
    })
    clearSceneHistory()
    stop = initSpatialGridSync()
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        [slab.id]: { ...slab, elevation: 2 },
        [level.id]: { ...level, height: 4 },
      },
    })
    useScene.getState().dirtyNodes.clear()
    useScene.temporal.getState().undo()
    expect(useScene.getState().dirtyNodes.has(item.id)).toBe(true)
    expect(useScene.getState().dirtyNodes.has(wall.id)).toBe(true)
    expect(
      spatialGridManager.getSlabSupportForItem(level.id, item.position, [0.2, 1, 0.2], [0, 0, 0])
        .elevation,
    ).toBe(1)
    await Promise.resolve()
  })
})

describe('bulk slab-change guard', () => {
  let stopSync = () => {}

  // One level: a perimeter wall along y = 1 and a floor slab that contains it.
  // Plates are small interior squares kept away from the wall, so the per-slab
  // overlap scan would never dirty the wall — only the bulk superset does.
  const wall = makeChild('wall_bulk', 'wall', 'level_bulk')
  const floor = makeSlab('slab_floor', 'level_bulk', { polygon: SQUARE })
  function plates(count: number): AnyNode[] {
    return Array.from({ length: count }, (_, index) => {
      const x = 0.2 + (index % 16) * 0.22
      const y = 2.5 + Math.floor(index / 16) * 0.0002
      return makeSlab(`slab_plate_${index}`, 'level_bulk', {
        polygon: [
          [x, y],
          [x + 0.2, y],
          [x + 0.2, y + 0.2],
          [x, y + 0.2],
        ],
        elevation: 0.5,
      })
    })
  }
  function sceneWith(extra: AnyNode[]): Record<AnyNodeId, AnyNode> {
    const level = makeLevel('level_bulk', 0, 2.5, [
      wall.id,
      floor.id,
      ...extra.map((node) => node.id),
    ])
    return nodesFor(level, wall, floor, ...extra)
  }
  function write(nodes: Record<AnyNodeId, AnyNode>) {
    useScene.setState({ dirtyNodes: new Set<AnyNodeId>() })
    const started = performance.now()
    useScene.setState({ nodes })
    return performance.now() - started
  }

  beforeEach(() => {
    spatialGridManager.clear()
    useScene.setState({
      collections: {},
      dirtyNodes: new Set<AnyNodeId>(),
      nodes: sceneWith([]),
      readOnly: false,
      rootNodeIds: ['level_bulk'] as AnyNodeId[],
    } as never)
    clearSceneHistory()
    stopSync = initSpatialGridSync()
    useScene.setState({ dirtyNodes: new Set<AnyNodeId>() })
  })

  afterEach(() => {
    stopSync()
    spatialGridManager.clear()
  })

  test('counts added, removed and reshaped slabs only', () => {
    const before = sceneWith([])
    const added = sceneWith(plates(3))
    expect(countBulkSlabChanges(added, before)).toBe(3)
    expect(countBulkSlabChanges(before, added)).toBe(3)
    const moved = { ...added, slab_plate_0: { ...added.slab_plate_0, elevation: 0.9 } }
    expect(countBulkSlabChanges(moved as never, added)).toBe(1)
    const renamedWall = { ...added, wall_bulk: { ...added.wall_bulk, thickness: 0.2 } }
    expect(countBulkSlabChanges(renamedWall as never, added)).toBe(0)
  })

  test('below the threshold the per-slab scan runs and leaves a non-overlapping wall clean', () => {
    write(sceneWith(plates(BULK_SLAB_CHANGE_THRESHOLD - 1)))
    expect(useScene.getState().dirtyNodes.has(wall.id as AnyNodeId)).toBe(false)
  })

  test('at the threshold the superset sweep marks the wall once and skips the scans', () => {
    write(sceneWith(plates(BULK_SLAB_CHANGE_THRESHOLD)))
    expect(useScene.getState().dirtyNodes.has(wall.id as AnyNodeId)).toBe(true)
  })

  test('a 3,000-slab write stays linear and later single-slab edits stay targeted', () => {
    const many = plates(3000)
    // Unguarded: 3,000 slabs × 2 scans × ~3,000 nodes with a parent walk each.
    const elapsed = write(sceneWith(many))
    expect(elapsed).toBeLessThan(budget(1500))
    expect(useScene.getState().dirtyNodes.has(wall.id as AnyNodeId)).toBe(true)

    // One interior plate moves: nothing it overlaps, so the wall stays clean.
    const nodes = useScene.getState().nodes
    write({
      ...nodes,
      slab_plate_7: { ...nodes.slab_plate_7, elevation: 0.9 },
    } as Record<AnyNodeId, AnyNode>)
    expect(useScene.getState().dirtyNodes.has(wall.id as AnyNodeId)).toBe(false)

    // The floor slab under the wall moves: the targeted overlap rule still fires.
    write({
      ...useScene.getState().nodes,
      slab_floor: { ...floor, elevation: 0.3 },
    } as Record<AnyNodeId, AnyNode>)
    expect(useScene.getState().dirtyNodes.has(wall.id as AnyNodeId)).toBe(true)
  })
})

test('hosted items survive child-first packets and later host updates', async () => {
  const document = useScene.document
  const original = document.snapshot()
  const level = makeLevel('level_mount', 0, 3, ['wall_mount', 'ceiling_mount'])
  const wall = {
    ...makeChild('wall_mount', 'wall', level.id),
    children: ['item_wall'],
    height: 3,
  } as AnyNode
  const ceiling = {
    ...makeChild('ceiling_mount', 'ceiling', level.id),
    children: ['item_ceiling'],
    height: 3,
  } as AnyNode
  const item = (attachTo: string, host: AnyNode) =>
    ItemNode.parse({
      id: `item_${attachTo}`,
      parentId: host.id,
      position: [2, 1, 2],
      asset: {
        id: 'lamp',
        name: 'Lamp',
        category: 'lamp',
        src: '/lamp.glb',
        dimensions: [1, 1, 1],
        attachTo,
      },
    })
  spatialGridManager.clear()
  const stop = initSpatialGridSync()
  try {
    const publish = (nodes: AnyNode[], append: boolean) =>
      document.loadChunked(
        { ...original, nodes: nodesFor(...nodes), rootNodeIds: [level.id] },
        {
          epoch: 'mounts',
          batch: { append, final: append, rank: {} },
        },
      )
    const collisions = () => [
      spatialGridManager.getWallForItem(level.id, 'item_wall'),
      spatialGridManager.canPlaceOnWall(level.id, wall.id, 2, 1, [1, 1, 1]).conflictIds,
      spatialGridManager.canPlaceOnCeiling(ceiling.id, [2, 1, 2], [1, 1, 1], [0, 0, 0]).conflictIds,
    ]
    await publish([item('wall', wall), item('ceiling', ceiling), level, wall, ceiling], false)
    const first = collisions()
    await publish(
      [
        { ...wall, name: 'West' },
        { ...ceiling, name: 'Cover' },
      ],
      true,
    )
    expect([first, collisions()]).toEqual(Array(2).fill([wall.id, ['item_wall'], ['item_ceiling']]))
  } finally {
    stop()
    document.load(original)
    spatialGridManager.clear()
  }
})

import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  applyHeightPatch,
  BlockNode,
  BuildingNode,
  CeilingNode,
  createSceneApi,
  createTerrainField,
  encodeTerrainField,
  FenceGateNode,
  FenceNode,
  flattenPatch,
  type GeometryContext,
  LevelNode,
  nodeRegistry,
  registerNode,
  resolveCeilingHeight,
  SlabNode,
  useScene,
} from '@pascal-app/core'
import { disposeObject3DResources } from '@pascal-app/viewer'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { Box3, Mesh } from 'three'
import { blockDefinition } from '../../block/definition'
import { ceilingDefinition } from '../../ceiling/definition'
import { fenceGateDefinition } from '../../fence-feature/definition'
import { slabRenderDefinition } from '../../slab/definition.render'
import { fenceDefinition } from '../definition'
import { fenceBaseElevation } from '../definition.render'
import { resolveFenceLiftElevation, resolveFenceLiftElevationForNodes } from '../lift'
import FenceSystems from '../system'

const LEVEL_ID = 'level-1'

function makeDeck(elevation: number, parentId: string | null = LEVEL_ID): SlabNode {
  return SlabNode.parse({
    parentId,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
    elevation,
    thickness: 0.05,
  })
}

function makeRailing(
  supportSlabId: string | undefined,
  parentId: string | null = LEVEL_ID,
  supportOffset?: number,
) {
  return FenceNode.parse({
    parentId,
    start: [0, 0],
    end: [4, 0],
    supportSlabId,
    supportOffset,
  })
}

function resolverFor(...nodes: AnyNode[]) {
  const byId = new Map(nodes.map((node) => [node.id as string, node]))
  return (id: string) => byId.get(id)
}

describe('resolveFenceLiftElevation', () => {
  test('lifts onto the host slab walking surface', () => {
    const deck = makeDeck(1.25)
    const railing = makeRailing(deck.id)
    expect(resolveFenceLiftElevation(railing, resolverFor(deck))).toBe(1.25)
  })

  test('unhosted fence stays on the level floor', () => {
    const railing = makeRailing(undefined)
    expect(resolveFenceLiftElevation(railing, resolverFor())).toBe(0)
  })

  test('adds a manual support offset without changing the support source', () => {
    const deck = makeDeck(1.25)

    expect(resolveFenceLiftElevation(makeRailing(deck.id, LEVEL_ID, 0.4), resolverFor(deck))).toBe(
      1.65,
    )
    expect(resolveFenceLiftElevation(makeRailing(undefined, LEVEL_ID, -0.3), resolverFor())).toBe(
      -0.3,
    )
  })

  test('stale host (slab gone) falls back to the floor', () => {
    const deck = makeDeck(1.25)
    const railing = makeRailing(deck.id)
    expect(resolveFenceLiftElevation(railing, resolverFor())).toBe(0)
  })

  test('host on another level does not lift the fence', () => {
    const deck = makeDeck(1.25, 'level-2')
    const railing = makeRailing(deck.id)
    expect(resolveFenceLiftElevation(railing, resolverFor(deck))).toBe(0)
  })

  test('host id resolving to a non-slab node is ignored', () => {
    const deck = makeDeck(1.25)
    const impostor = makeRailing(undefined)
    const railing = makeRailing(impostor.id)
    expect(resolveFenceLiftElevation(railing, resolverFor(deck, impostor))).toBe(0)
  })

  test('an unhosted fence stands on the ground, not the storey plane', () => {
    const railing = makeRailing(undefined)
    expect(resolveFenceLiftElevation(railing, resolverFor(), 1.4)).toBe(1.4)
    // The offset is a delta from the support, so it rides the ground with it.
    expect(
      resolveFenceLiftElevation(makeRailing(undefined, LEVEL_ID, 0.2), resolverFor(), 1.4),
    ).toBeCloseTo(1.6)
  })

  test('a live host slab wins over the ground under it', () => {
    // A deck pad on a hillside is a built surface: the railing on it stays flat
    // at the pad's elevation rather than following the terrain around it.
    const deck = makeDeck(1.25)
    expect(resolveFenceLiftElevation(makeRailing(deck.id), resolverFor(deck), 1.4)).toBe(1.25)
  })

  test('a stale host falls back to the ground, not to zero', () => {
    const deck = makeDeck(1.25)
    const railing = makeRailing(deck.id)
    // Deleted host.
    expect(resolveFenceLiftElevation(railing, resolverFor(), 1.4)).toBe(1.4)
    // Host on another level.
    const offLevel = makeDeck(1.25, 'level-2')
    expect(resolveFenceLiftElevation(makeRailing(offLevel.id), resolverFor(offLevel), 1.4)).toBe(
      1.4,
    )
  })
})

describe('resolveFenceLiftElevationForNodes', () => {
  const SPACING = 1
  const COLS = 9

  /** A site whose ground is a flat plateau at `height`, covering the fence. */
  function plateauSite(height: number) {
    let field = createTerrainField({
      cols: COLS,
      rows: COLS,
      spacing: SPACING,
      origin: [-4, -4],
    })
    const patch = flattenPatch(field, { minX: -4, minZ: -4, maxX: 4, maxZ: 4 }, height)
    if (patch) field = applyHeightPatch(field, patch)
    return {
      id: 'site_test',
      type: 'site',
      object: 'node',
      parentId: null,
      visible: true,
      metadata: {},
      children: ['building_a'],
      terrain: encodeTerrainField(field),
    } as unknown as AnyNode
  }

  /** `level_0` at grade under a building on `site_test`, holding one fence. */
  function sceneWith(fence: AnyNode, site: AnyNode | null) {
    return Object.fromEntries(
      [
        ...(site ? [site] : []),
        BuildingNode.parse({
          id: 'building_a',
          parentId: site?.id ?? null,
          children: ['level_0'],
        }),
        LevelNode.parse({
          id: 'level_0',
          level: 0,
          height: 2.5,
          parentId: 'building_a',
          children: [fence.id],
        }),
        fence,
      ].map((node) => [node.id, node]),
    ) as Record<string, AnyNode>
  }

  function railingOnLevel(supportSlabId?: string, supportOffset?: number) {
    return FenceNode.parse({
      id: 'fence_test',
      parentId: 'level_0',
      start: [0, 0],
      end: [3, 0],
      supportSlabId,
      supportOffset,
    }) as AnyNode
  }

  test('an unhosted fence inherits the sculpted ground', () => {
    const fence = railingOnLevel()
    const nodes = sceneWith(fence, plateauSite(1.5))
    expect(resolveFenceLiftElevationForNodes(fence as never, nodes)).toBeCloseTo(1.5)
  })

  test('no terrain keeps the fence on the storey plane', () => {
    const fence = railingOnLevel()
    expect(resolveFenceLiftElevationForNodes(fence as never, sceneWith(fence, null))).toBe(0)
  })

  test('a manual offset stays a delta from the ground', () => {
    const fence = railingOnLevel(undefined, 0.25)
    const nodes = sceneWith(fence, plateauSite(1.5))
    expect(resolveFenceLiftElevationForNodes(fence as never, nodes)).toBeCloseTo(1.75)
  })
})

test('curved hosted fence geometry and handles retain the lifted slab datum', () => {
  const level = LevelNode.parse({ id: 'level_datum', children: [] })
  const deck = makeDeck(1.25, level.id)
  const base = SlabNode.parse({
    parentId: level.id,
    polygon: deck.polygon,
    plateRole: 'base',
    floorHeight: 1.05,
    referenceFloorElevation: 0.05,
  })
  const railing = FenceNode.parse({
    ...makeRailing(deck.id, level.id, 0.25),
    path: [
      [0, 0],
      [2, 1],
      [4, 0],
    ],
    style: 'guard',
  })
  level.children = [base.id, deck.id, railing.id]
  const nodes = Object.fromEntries([level, base, deck, railing].map((node) => [node.id, node]))
  const ctx: GeometryContext = {
    resolve: (id) => nodes[id] as never,
    parent: level,
    children: [],
    siblings: [],
    levelBaseAt: () => 0,
    supportHeightAt: () => 20,
  }
  const geometry = fenceDefinition.geometry!(railing, ctx, 'rendered', false)
  expect(new Box3().setFromObject(geometry).min.y).toBeCloseTo(2.5)
  const sceneApi = createSceneApi({
    getState: () => ({ nodes }),
  } as never)
  const handles =
    typeof fenceDefinition.handles === 'function'
      ? fenceDefinition.handles(railing, sceneApi)
      : fenceDefinition.handles!
  const position = handles.find((handle) => handle.kind === 'extent' && handle.shape === 'tracker')!
    .placement!.position
  expect(typeof position === 'function' ? position(railing, sceneApi)[1] : position[1]).toBeCloseTo(
    2.5,
  )
  disposeObject3DResources(geometry)
})

test('a fence and its gate on a height-less ceiling stand under the thick floor above', () => {
  const restore = nodeRegistry._snapshot()
  nodeRegistry._register(ceilingDefinition)
  try {
    const square: [number, number][] = [
      [0, 0],
      [6, 0],
      [6, 6],
      [0, 6],
    ]
    const building = BuildingNode.parse({ id: 'building_ceiling', children: [] })
    const ground = LevelNode.parse({ id: 'level_ground', level: 0, parentId: building.id })
    const upper = LevelNode.parse({ id: 'level_upper', level: 1, parentId: building.id })
    const ceiling = CeilingNode.parse({ parentId: ground.id, polygon: square })
    const floor = SlabNode.parse({ parentId: upper.id, polygon: square, thickness: 0.6 })
    const fence = FenceNode.parse({
      parentId: ground.id,
      start: [1, 1],
      end: [4, 1],
      supportSurfaceNodeId: ceiling.id,
    })
    building.children = [ground.id, upper.id]
    ground.children = [ceiling.id, fence.id]
    upper.children = [floor.id]
    const nodes = Object.fromEntries(
      [building, ground, upper, ceiling, floor, fence].map((node) => [node.id, node]),
    ) as Record<string, AnyNode>
    const ctx: GeometryContext = {
      resolve: (id) => nodes[id] as never,
      parent: ground,
      children: [],
      siblings: [],
      levelBaseAt: () => 0,
    }
    const geometry = fenceDefinition.geometry!(fence, ctx, 'rendered', false)
    const ceilingHeight = resolveCeilingHeight(ceiling, nodes as never)
    expect(new Box3().setFromObject(geometry).min.y).toBeCloseTo(ceilingHeight)
    // A gate draws on its own, with its fence as parent, at the fence's elevation.
    const gate = FenceGateNode.parse({ parentId: fence.id, center: 1.5 })
    const gateGeometry = fenceGateDefinition.geometry!(
      gate,
      { ...ctx, parent: fence },
      'rendered',
      false,
    )
    expect(gateGeometry.children[0]!.position.y).toBeCloseTo(ceilingHeight)
    for (const built of [geometry, gateGeometry])
      built.traverse((object) => {
        if (object instanceof Mesh) object.geometry.dispose()
      })
  } finally {
    restore()
  }
})

/** The lift of a fence body (on its level) and of its gate (on the fence), as the viewer builds them. */
function bodyAndGateLift(nodes: Record<string, AnyNode>, level: LevelNode, fence: FenceNode) {
  const ctx: GeometryContext = {
    resolve: (id) => nodes[id] as never,
    parent: level,
    children: [],
    siblings: [],
    levelBaseAt: () => 0,
  }
  const gate = FenceGateNode.parse({ parentId: fence.id, center: 1.5 })
  const built = [
    fenceDefinition.geometry!(fence, ctx, 'rendered', false),
    fenceGateDefinition.geometry!(gate, { ...ctx, parent: fence }, 'rendered', false),
  ]
  const lifts = built.map((group) => group.children[0]!.position.y)
  for (const group of built)
    group.traverse((object) => {
      if (object instanceof Mesh) object.geometry.dispose()
    })
  return lifts
}

test('a level parented to itself ends the walk up from a fence instead of hanging', () => {
  const restore = nodeRegistry._snapshot()
  nodeRegistry._register(ceilingDefinition)
  try {
    const level = LevelNode.parse({ id: 'level_self', level: 0 })
    const ceiling = CeilingNode.parse({
      parentId: level.id,
      polygon: [
        [0, 0],
        [6, 0],
        [6, 6],
        [0, 6],
      ],
    })
    const fence = FenceNode.parse({
      parentId: level.id,
      start: [1, 1],
      end: [4, 1],
      supportSurfaceNodeId: ceiling.id,
    })
    level.children = [ceiling.id, fence.id]
    const unlinked = Object.fromEntries([level, ceiling, fence].map((node) => [node.id, node]))
    const cyclic = { ...unlinked, [level.id]: { ...level, parentId: level.id } as AnyNode }
    expect(bodyAndGateLift(cyclic, cyclic[level.id] as LevelNode, fence)).toEqual(
      bodyAndGateLift(unlinked, level, fence),
    )
  } finally {
    restore()
  }
})

test('a gate on a block inside a raised base plate stands where its own storey puts it', () => {
  const restore = nodeRegistry._snapshot()
  nodeRegistry._register(blockDefinition)
  try {
    const square: [number, number][] = [
      [0, 0],
      [6, 0],
      [6, 6],
      [0, 6],
    ]
    const building = BuildingNode.parse({ id: 'building_plate', children: ['level_plate'] })
    const level = LevelNode.parse({ id: 'level_plate', level: 0, parentId: building.id })
    const plate = SlabNode.parse({
      parentId: level.id,
      polygon: square,
      plateRole: 'base',
      floorHeight: 1.05,
      referenceFloorElevation: 0.05,
    })
    const block = BlockNode.parse({ parentId: level.id, position: [2, 0, 2] })
    const fence = FenceNode.parse({
      parentId: level.id,
      start: [1, 1],
      end: [4, 1],
      supportSurfaceNodeId: block.id,
    })
    level.children = [plate.id, block.id, fence.id]
    const withPlate = Object.fromEntries(
      [building, level, plate, block, fence].map((node) => [node.id, node]),
    ) as Record<string, AnyNode>
    const withoutPlate = {
      ...withPlate,
      [level.id]: { ...level, children: [block.id, fence.id] } as AnyNode,
    }
    delete withoutPlate[plate.id]
    // The gate's own context never held the fence's storey plate.
    expect(bodyAndGateLift(withPlate, level, fence)[1]).toBeCloseTo(
      bodyAndGateLift(withoutPlate, level, fence)[1]!,
    )
  } finally {
    restore()
  }
})

test('a railing hosted on a sloped slab lifts and slopes along the ramp surface', () => {
  const level = LevelNode.parse({ id: 'level_ramp', children: [] })
  const ramp = SlabNode.parse({
    id: 'slab_ramp',
    parentId: level.id,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 2],
      [0, 2],
    ],
    elevation: 0.2,
    thickness: 0.1,
    slope: { direction: 0, pitch: 45 }, // y(x, z) = 0.2 + x
  })
  const railing = FenceNode.parse({
    id: 'fence_on_ramp',
    parentId: level.id,
    supportSlabId: ramp.id,
    start: [1, 0],
    end: [3, 0],
    height: 1.0,
    style: 'rail',
    baseStyle: 'floating',
    baseHeight: 0,
  })
  level.children = [ramp.id, railing.id]
  const nodes = Object.fromEntries([level, ramp, railing].map((n) => [n.id, n]))
  const ctx: GeometryContext = {
    resolve: (id) => nodes[id] as never,
    parent: level,
    children: [],
    siblings: [],
    levelBaseAt: () => 0,
  }
  expect(resolveFenceLiftElevationForNodes(railing, nodes)).toBeCloseTo(1.2, 4)
  expect(resolveFenceLiftElevationForNodes(railing, nodes, railing.end)).toBeCloseTo(3.2, 4)
  const group = fenceDefinition.geometry!(railing, ctx, 'rendered', false)
  const box = new Box3().setFromObject(group)
  // At x=1 slab top is 1.2; at x=3 slab top is 3.2 + 1.0 rail height = 4.2
  expect(box.min.y).toBeCloseTo(1.2, 2)
  expect(box.max.y).toBeGreaterThan(4.1)
  group.traverse((object) => {
    if (object instanceof Mesh) object.geometry.dispose()
  })
})

test('a level-mode railing on a sloped slab keeps fenceBaseElevation flat at start', () => {
  const level = LevelNode.parse({ id: 'level_ramp_flat', children: [] })
  const ramp = SlabNode.parse({
    id: 'slab_ramp_flat',
    parentId: level.id,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 2],
      [0, 2],
    ],
    elevation: 0.2,
    thickness: 0.1,
    slope: { direction: 0, pitch: 45 },
  })
  const railing = FenceNode.parse({
    id: 'fence_level_on_ramp',
    parentId: level.id,
    supportSlabId: ramp.id,
    surfaceMode: 'level',
    start: [1, 0],
    end: [3, 0],
    height: 1.0,
    style: 'rail',
    baseStyle: 'floating',
    baseHeight: 0,
  })
  level.children = [ramp.id, railing.id]
  const nodes = Object.fromEntries([level, ramp, railing].map((n) => [n.id, n]))
  const sceneApi = createSceneApi({ getState: () => ({ nodes }) } as never)
  expect(fenceBaseElevation(railing, sceneApi, railing.start)).toBeCloseTo(1.2, 4)
  expect(fenceBaseElevation(railing, sceneApi, railing.end)).toBeCloseTo(1.2, 4)
})

test('a selected-surface railing targeting a sloped slab via supportSurfaceNodeId resolves point lift and level-mode clamp', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  try {
    registerNode(slabRenderDefinition as never)
    const level = LevelNode.parse({ id: 'level_selected_ramp', children: [] })
    const ramp = SlabNode.parse({
      id: 'slab_selected_ramp',
      parentId: level.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 2],
        [0, 2],
      ],
      elevation: 0.2,
      thickness: 0.1,
      slope: { direction: 0, pitch: 45 }, // y(x) = 0.2 + x
    })
    const selectedRailing = FenceNode.parse({
      id: 'fence_selected_ramp',
      parentId: level.id,
      supportSurfaceNodeId: ramp.id,
      surfaceMode: 'selected',
      start: [1, 1],
      end: [3, 1],
      height: 1.0,
    })
    const levelModeSelected = { ...selectedRailing, surfaceMode: 'level' as const }
    level.children = [ramp.id, selectedRailing.id]
    const nodes = Object.fromEntries([level, ramp, selectedRailing].map((n) => [n.id, n]))
    const sceneApi = createSceneApi({ getState: () => ({ nodes }) } as never)

    expect(
      resolveFenceLiftElevationForNodes(selectedRailing, nodes, selectedRailing.start),
    ).toBeCloseTo(1.2, 4)
    expect(
      resolveFenceLiftElevationForNodes(selectedRailing, nodes, selectedRailing.end),
    ).toBeCloseTo(3.2, 4)
    expect(fenceBaseElevation(selectedRailing, sceneApi, selectedRailing.end)).toBeCloseTo(3.2, 4)
    expect(fenceBaseElevation(levelModeSelected, sceneApi, levelModeSelected.end)).toBeCloseTo(
      1.2,
      4,
    )

    // Stale cross-level supportSurfaceNodeId falls back cleanly to same-level supportSlabId
    const otherLevelSlab = SlabNode.parse({
      id: 'slab_other_level',
      parentId: 'level_other',
      polygon: ramp.polygon,
      elevation: 9.0,
      thickness: 0.1,
    })
    const crossLevelFallback = {
      ...selectedRailing,
      supportSurfaceNodeId: otherLevelSlab.id,
      supportSlabId: ramp.id,
    }
    const nodesWithOther = { ...nodes, [otherLevelSlab.id]: otherLevelSlab }
    expect(
      resolveFenceLiftElevationForNodes(crossLevelFallback, nodesWithOther, selectedRailing.end),
    ).toBeCloseTo(3.2, 4)

    // Valid non-slab selected surface (BlockNode) wins over sloped supportSlabId across handles, mesh, and gates
    registerNode(blockDefinition as never)
    const { createHeadlessFenceContext, resolveFenceGeometryDependencies } = await import(
      '../plain-geometry'
    )
    const { resolveFenceFeatureGeometryDependenciesForNodes } = await import(
      '../../fence-feature/plain-geometry'
    )
    const block = BlockNode.parse({
      id: 'block_selected_host',
      parentId: level.id,
      position: [2, 0, 1],
    })
    const blockTop = blockDefinition.capabilities?.surfaces?.top?.height
    const expectedBlockLift =
      typeof blockTop === 'function' ? blockTop(block, { nodes: {} }) : (blockTop ?? 1)
    const fenceOnBlockOverRamp = FenceNode.parse({
      id: 'fence_selected_block_over_ramp',
      parentId: level.id,
      surfaceMode: 'selected',
      supportSurfaceNodeId: block.id,
      supportSlabId: ramp.id,
      start: [1, 1],
      end: [3, 1],
      height: 1.0,
    })
    const gateOnBlockFence = FenceGateNode.parse({
      id: 'fence-gate_selected_block_over_ramp',
      parentId: fenceOnBlockOverRamp.id,
      center: 1,
      width: 0.8,
    })
    const blockNodes: Record<string, AnyNode> = {
      [level.id]: {
        ...level,
        children: [ramp.id, block.id, fenceOnBlockOverRamp.id],
      },
      [ramp.id]: ramp,
      [block.id]: block,
      [fenceOnBlockOverRamp.id]: { ...fenceOnBlockOverRamp, children: [gateOnBlockFence.id] },
      [gateOnBlockFence.id]: gateOnBlockFence,
    }
    const blockSceneApi = createSceneApi({ getState: () => ({ nodes: blockNodes }) } as never)
    expect(
      fenceBaseElevation(fenceOnBlockOverRamp, blockSceneApi, fenceOnBlockOverRamp.end),
    ).toBeCloseTo(expectedBlockLift, 4)
    const blockFenceCtx = createHeadlessFenceContext(fenceOnBlockOverRamp, blockNodes)
    const blockFenceDeps = resolveFenceGeometryDependencies(fenceOnBlockOverRamp, blockFenceCtx)
    expect(blockFenceDeps.lift).toBeCloseTo(expectedBlockLift, 4)
    expect(blockFenceDeps.terrainProfile).toBeUndefined()
    const blockGateDeps = resolveFenceFeatureGeometryDependenciesForNodes(
      gateOnBlockFence,
      blockNodes,
    )
    expect(blockGateDeps.pickSupport).toBeCloseTo(0, 4)

    // Cross-level non-slab BlockNode in selected mode still falls back to same-level sloped supportSlabId,
    // and curved selected-mode railings targeting the sloped slab preserve point-sampled slope elevation.
    const otherLevelBlock = BlockNode.parse({
      id: 'block_other_level_selected',
      parentId: 'level_other',
      position: [2, 0, 1],
    })
    const curvedSelectedRampFence = FenceNode.parse({
      ...selectedRailing,
      id: 'fence_curved_selected_ramp',
      supportSlabId: ramp.id,
      curveOffset: 0.25,
    })
    const crossBlockFence = FenceNode.parse({
      ...fenceOnBlockOverRamp,
      id: 'fence_cross_block_over_ramp',
      supportSurfaceNodeId: otherLevelBlock.id,
    })
    const extNodes: Record<string, AnyNode> = {
      ...blockNodes,
      [otherLevelBlock.id]: otherLevelBlock,
      [curvedSelectedRampFence.id]: curvedSelectedRampFence,
      [crossBlockFence.id]: crossBlockFence,
    }
    const extSceneApi = createSceneApi({ getState: () => ({ nodes: extNodes }) } as never)
    expect(
      fenceBaseElevation(curvedSelectedRampFence, extSceneApi, curvedSelectedRampFence.end),
    ).toBeCloseTo(3.2, 4)
    expect(fenceBaseElevation(crossBlockFence, extSceneApi, crossBlockFence.end)).toBeCloseTo(
      3.2,
      4,
    )
    const crossBlockCtx = createHeadlessFenceContext(crossBlockFence, extNodes)
    const crossBlockDeps = resolveFenceGeometryDependencies(crossBlockFence, crossBlockCtx)
    expect(crossBlockDeps.lift).toBeCloseTo(1.2, 4)
    expect(crossBlockDeps.terrainProfile).toBeDefined()

    // Curved/pathed railing in selected mode targeting a flat-top BlockNode (over a sloped supportSlabId)
    // stays at the block's top height across handles, mesh, and gates instead of dropping to terrain.
    const curvedBlockFence = FenceNode.parse({
      ...fenceOnBlockOverRamp,
      id: 'fence_curved_selected_block',
      curveOffset: 0.45,
    })
    const curvedBlockGate = FenceGateNode.parse({
      ...gateOnBlockFence,
      id: 'fence-gate_curved_selected_block',
      parentId: curvedBlockFence.id,
    })
    const curvedBlockNodes: Record<string, AnyNode> = {
      ...extNodes,
      [curvedBlockFence.id]: { ...curvedBlockFence, children: [curvedBlockGate.id] },
      [curvedBlockGate.id]: curvedBlockGate,
    }
    const curvedBlockSceneApi = createSceneApi({
      getState: () => ({ nodes: curvedBlockNodes }),
    } as never)
    expect(
      fenceBaseElevation(curvedBlockFence, curvedBlockSceneApi, curvedBlockFence.end),
    ).toBeCloseTo(expectedBlockLift, 4)
    const curvedBlockCtx = createHeadlessFenceContext(curvedBlockFence, curvedBlockNodes)
    const curvedBlockDeps = resolveFenceGeometryDependencies(curvedBlockFence, curvedBlockCtx)
    expect(curvedBlockDeps.lift).toBeCloseTo(expectedBlockLift, 4)
    expect(curvedBlockDeps.terrainProfile).toBeUndefined()
    const curvedBlockGateDeps = resolveFenceFeatureGeometryDependenciesForNodes(
      curvedBlockGate,
      curvedBlockNodes,
    )
    expect(curvedBlockGateDeps.pickSupport).toBeCloseTo(0, 4)
  } finally {
    restoreRegistry()
  }
})

test('fence support tracking skips unrelated records and follows added and deleted supports', async () => {
  const previous = useScene.getState()
  const level = LevelNode.parse({})
  const slab = makeDeck(1, level.id)
  const fence = { ...makeRailing(undefined, level.id), curveOffset: 0.5 }
  useScene.setState({
    nodes: { [level.id]: level },
    rootNodeIds: [level.id],
    dirtyNodes: new Set(),
  })
  const { diagnostics } = useScene.document
  let scans = 0
  let before = 0
  const start = useScene.subscribeChanges(() => {
    before = diagnostics.nodeEnumerations
  })
  const cancel = globalThis.cancelAnimationFrame
  globalThis.cancelAnimationFrame ??= () => {}
  const view = await create(createElement(FenceSystems))
  const end = useScene.subscribeChanges(() => {
    scans += diagnostics.nodeEnumerations - before
  })
  try {
    useScene.getState().updateNode(level.id, { name: 'Basement' })
    useScene.getState().createNode(fence, level.id)
    useScene.getState().clearDirty(fence.id)
    useScene.getState().createNode(slab, level.id)
    expect(useScene.getState().dirtyNodes.has(fence.id)).toBe(true)
    useScene.getState().clearDirty(fence.id)
    useScene.getState().deleteNode(slab.id)
    expect(useScene.getState().dirtyNodes.has(fence.id)).toBe(true)
    expect(scans).toBe(0)
  } finally {
    start()
    end()
    await view.unmount()
    if (!cancel) Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
    useScene.setState(previous, true)
  }
})

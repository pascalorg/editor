import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  activeSpatialGrid,
  createSnapshotSpatialGrid,
  withSpatialGrid,
} from '../hooks/spatial-grid/spatial-grid-manager'
import { getDoorOpeningSize } from '../lib/door-opening'
import { resolveLevelId } from '../lib/node-ancestry'
import { getOpeningWallCut } from '../lib/opening-floor-datum'
import { nodeRegistry, registerNode } from '../registry/registry'
import type { FrameContext } from '../registry/types'
import { matchesNodePredicate } from '../runtime/dependencies'
import { registerNodeQueries } from '../runtime/node-queries'
import { editRecord } from '../runtime/record-edits'
import { BaseNode } from '../schema/base'
import { BuildingNode } from '../schema/nodes/building'
import { CeilingNode } from '../schema/nodes/ceiling'
import { ChimneyNode } from '../schema/nodes/chimney'
import { DoorNode } from '../schema/nodes/door'
import { ItemNode } from '../schema/nodes/item'
import { LevelNode } from '../schema/nodes/level'
import { RoofSegmentNode } from '../schema/nodes/roof-segment'
import { SlabNode } from '../schema/nodes/slab'
import { WallNode } from '../schema/nodes/wall'
import { WindowNode } from '../schema/nodes/window'
import type { AnyNode } from '../schema/types'
import { createSceneEnvironment } from '../store/scene-environment'
import { createSceneStore } from '../store/use-scene'
import { ceilingFrame } from './node-frames'
import { type Frame, IDENTITY_FRAME } from './spatial'
import { nodeLevelFrame, worldPose, worldPoses } from './world-pose'

test('nodeLevelFrame resolves each host once per shared cache', () => {
  const level = LevelNode.parse({ id: 'level_cache' })
  const wall = WallNode.parse({ id: 'wall_cache', parentId: level.id, start: [0, 0], end: [4, 0] })
  const windows = [1, 2, 3].map((x) =>
    WindowNode.parse({ parentId: wall.id, wallId: wall.id, position: [x, 1, 0] }),
  )
  const nodes: Record<string, AnyNode> = { [level.id]: level, [wall.id]: wall }
  for (const window of windows) nodes[window.id] = window

  const cache = new Map<string, Frame>()
  const first = nodeLevelFrame(windows[0]!.id, nodes, undefined, { cache })
  expect(cache.has(wall.id)).toBe(true)
  // A cached host frame is reused as is: shift it and the next window follows.
  const shifted = { ...cache.get(wall.id)!, position: [10, 0, 0] as [number, number, number] }
  cache.set(wall.id, shifted)
  const second = nodeLevelFrame(windows[1]!.id, nodes, undefined, { cache })
  expect(second.position[0]).toBeCloseTo(12)
  expect(first.position[0]).toBeCloseTo(1)
  // Without a cache every call resolves afresh.
  expect(nodeLevelFrame(windows[1]!.id, nodes).position[0]).toBeCloseTo(2)
})

test('poses on one unchanged scene read their level floors once, and an edit is read again', () => {
  const level = LevelNode.parse({ id: 'level_floors' })
  const slab = SlabNode.parse({
    id: 'slab_floors',
    parentId: level.id,
    elevation: 0.3,
    polygon: [
      [0, 0],
      [20, 0],
      [20, 4],
      [0, 4],
    ],
  })
  const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [20, 0] })
  const items = Array.from({ length: 12 }, (_, i) =>
    ItemNode.parse({
      parentId: level.id,
      position: [i + 1, 0, 2],
      asset: {
        id: 'box',
        name: 'Box',
        category: 'furniture',
        thumbnail: '',
        src: '/box.glb',
        dimensions: [0.5, 0.5, 0.5],
      },
    }),
  )
  const nodes: Record<string, AnyNode> = Object.fromEntries(
    [level, slab, wall, ...items].map((node) => [node.id, node]),
  )
  let reads = 0
  registerNodeQueries(
    nodes,
    (where) => {
      if (Array.isArray(where.type)) reads++
      return Object.values(nodes).filter((node) => matchesNodePredicate(node, where))
    },
    undefined,
    { immutable: true },
  )
  for (const item of items) expect(nodeLevelFrame(item.id, nodes).position[1]).toBeCloseTo(0.3)
  expect(reads).toBe(1)

  const edited = editRecord(nodes)
  expect(nodeLevelFrame(items[0]!.id, edited).position[1]).toBeCloseTo(0.3)
  edited[slab.id] = { ...slab, elevation: 0.5 }
  expect(nodeLevelFrame(items[0]!.id, edited).position[1]).toBeCloseTo(0.5)
  expect(nodeLevelFrame(items[0]!.id, nodes).position[1]).toBeCloseTo(0.3)
})

test('a plan-only frame skips heights but keeps plan placement', () => {
  const level = LevelNode.parse({ id: 'level_plan' })
  const wall = WallNode.parse({ id: 'wall_plan', parentId: level.id, start: [2, 1], end: [2, 5] })
  const window = WindowNode.parse({ parentId: wall.id, wallId: wall.id, position: [1, 1.2, 0] })
  const nodes: Record<string, AnyNode> = { [level.id]: level, [wall.id]: wall, [window.id]: window }
  const full = nodeLevelFrame(window.id, nodes)
  const plan = nodeLevelFrame(window.id, nodes, undefined, { planOnly: true })
  expect(plan.position[0]).toBeCloseTo(full.position[0])
  expect(plan.position[2]).toBeCloseTo(full.position[2])
  expect(plan.position[2]).toBeCloseTo(2)
})

test('a wall or ceiling frame is level-local: its parent record is not read', () => {
  const wall = WallNode.parse({
    id: 'wall_lost',
    parentId: 'level_gone',
    start: [2, 1],
    end: [2, 5],
  })
  const window = WindowNode.parse({ parentId: wall.id, wallId: wall.id, position: [1, 1.2, 0] })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_lost',
    parentId: 'level_gone',
    height: 2.5,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
    ],
  })
  const building = BuildingNode.parse({ id: 'building_moved', position: [100, 0, 0] })
  const misplaced = WallNode.parse({ parentId: building.id, start: [3, 0], end: [5, 0] })
  const nodes: Record<string, AnyNode> = {
    [wall.id]: wall,
    [window.id]: window,
    [ceiling.id]: ceiling,
    [building.id]: building,
    [misplaced.id]: misplaced,
  }
  const placed = nodeLevelFrame(window.id, nodes).position
  expect([placed[0], placed[1], placed[2]]).toEqual([2, 1.2, 2])
  expect(nodeLevelFrame(ceiling.id, nodes).position[1]).toBeCloseTo(2.49)
  expect(nodeLevelFrame(ceiling.id, nodes, undefined, { planOnly: true })).toEqual(IDENTITY_FRAME)
  expect(nodeLevelFrame(misplaced.id, nodes).position[0]).toBe(3)
})

test('only own ids are nodes, and a raw chimney record without a yaw stands unturned', () => {
  expect(worldPose('toString', {})).toBeNull()
  const segment = RoofSegmentNode.parse({ id: 'rseg_raw', position: [1, 0, 2] })
  const chimney = {
    ...ChimneyNode.parse({ id: 'chimney_raw', parentId: segment.id, position: [0.5, 9, 0.5] }),
    rotation: undefined,
  } as unknown as AnyNode
  const pose = worldPose(chimney.id, { [segment.id]: segment, [chimney.id]: chimney })!
  expect(pose.position).toEqual([1.5, 0, 2.5])
  expect(pose.axes).toEqual(IDENTITY_FRAME.axes)
})

test('a contributed frame reads the scene a pose resolves on: the record given, links filled in', () => {
  const restore = nodeRegistry._snapshot()
  try {
    const calls: { node: AnyNode; ctx: FrameContext }[] = []
    registerNode({
      kind: 'acme-tag',
      schemaVersion: 1,
      schema: BaseNode,
      category: 'furnish',
      capabilities: {},
      frame: (node: AnyNode, ctx: FrameContext) => {
        calls.push({ node, ctx })
        return null
      },
    } as never)
    const tagged = (parentId: string | null) =>
      ({
        object: 'node',
        id: 'acme_tag',
        type: 'acme-tag',
        parentId,
        visible: true,
        metadata: {},
      }) as unknown as AnyNode
    const level = { ...LevelNode.parse({ id: 'level_given' }), children: ['acme_tag'] } as AnyNode

    // No link missing: the record and node as given.
    const tag = tagged(level.id)
    const linked: Record<string, AnyNode> = { [level.id]: level, [tag.id]: tag }
    expect(worldPose(tag.id, linked)).toBeNull()
    expect(calls[0]!.node).toBe(tag)
    expect(calls[0]!.ctx.nodes).toBe(linked)
    expect(calls[0]!.ctx.parent).toBe(level)

    // Linked to its level only through `children`: the view with that link filled in.
    const loose: Record<string, AnyNode> = { [level.id]: level, [tag.id]: tagged(null) }
    expect(worldPose(tag.id, loose)).toBeNull()
    expect(calls[1]!.node.parentId).toBe(level.id)
    expect(calls[1]!.ctx.nodes).not.toBe(loose)
    expect(calls[1]!.ctx.nodes[tag.id]).toBe(calls[1]!.node)
    expect(calls[1]!.ctx.parent).toBe(level)
  } finally {
    restore()
  }
})

test('a core frame wrapped in a contribution gives what it gives registered directly', () => {
  // A 4 m storey whose ceiling is linked to it only through `children`.
  const ceiling = CeilingNode.parse({
    id: 'ceiling_linked',
    parentId: null,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
    ],
  })
  const level = LevelNode.parse({ id: 'level_linked', height: 4, children: [ceiling.id] })
  const nodes: Record<string, AnyNode> = { [level.id]: level, [ceiling.id]: ceiling }
  const poseWith = (frame: (node: never, ctx: FrameContext) => Frame | null) => {
    const restore = nodeRegistry._snapshot()
    try {
      registerNode({
        kind: 'ceiling',
        schemaVersion: 1,
        schema: CeilingNode,
        category: 'structure',
        capabilities: {},
        frame,
      } as never)
      return worldPose(ceiling.id, nodes)
    } finally {
      restore()
    }
  }
  const direct = poseWith(ceilingFrame)
  expect(poseWith((node, ctx) => ceilingFrame(node, ctx))).toEqual(direct)
  expect(direct?.position[1]).toBeCloseTo(3.98)
})

test('the depth limit does not depend on the order poses are asked in', () => {
  // 34 nodes from the root to the leaf: one more than a hosting chain may hold.
  const chain = Array.from(
    { length: 34 },
    (_, i) =>
      ({
        object: 'node',
        id: `link_${i}`,
        type: 'acme-link',
        parentId: i ? `link_${i - 1}` : null,
        visible: true,
        metadata: {},
        position: [1, 0, 0],
      }) as unknown as AnyNode,
  )
  const nodes = Object.fromEntries(chain.map((node) => [node.id, node]))
  expect(() => worldPoses(nodes).pose('link_33')).toThrow('excessively deep')
  const rootFirst = worldPoses(nodes)
  for (let i = 0; i < 33; i++) expect(rootFirst.pose(`link_${i}`)?.position[0]).toBe(i + 1)
  expect(() => rootFirst.pose('link_33')).toThrow('excessively deep')
})

test('a pose handed out by a batch is the caller’s to change', () => {
  const level = LevelNode.parse({ id: 'level_owned', height: 3 })
  const wall = WallNode.parse({ id: 'wall_owned', parentId: level.id, start: [1, 0], end: [5, 0] })
  const poses = worldPoses({ [level.id]: level, [wall.id]: wall })
  poses.pose(level.id)!.position[0] = 100
  expect(poses.pose(wall.id)?.position[0]).toBe(1)
})

test('a children-only ceiling over a raised base plate resolves as with explicit links', () => {
  const square: [number, number][] = [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
  ]
  const ceiling = CeilingNode.parse({ id: 'ceiling_plate', polygon: square })
  // A base plate raised 1 m: the ceiling over it clamps 1 m higher.
  const plate = SlabNode.parse({
    id: 'slab_plate',
    polygon: square,
    plateRole: 'base',
    elevation: 1,
    floorHeight: 1,
    thickness: 0.2,
  })
  const level = LevelNode.parse({
    id: 'level_plate',
    height: 3,
    children: [plate.id, ceiling.id],
  })
  const scene = (parentId: string | null) =>
    ({
      [level.id]: level,
      [plate.id]: { ...plate, parentId },
      [ceiling.id]: { ...ceiling, parentId },
    }) as Record<string, AnyNode>
  const explicit = worldPose(ceiling.id, scene(level.id))!
  const loose = worldPose(ceiling.id, scene(null))!
  expect(loose).toEqual(explicit)
  const levelY = worldPose(level.id, scene(null))!.position[1]
  expect(loose.position[1] - levelY).toBeCloseTo(3.93)
})

test('plan-only mode reaches a core frame through a wrapper that rebuilds its context', () => {
  const restore = nodeRegistry._snapshot()
  try {
    registerNode({
      kind: 'ceiling',
      schemaVersion: 1,
      schema: CeilingNode,
      category: 'structure',
      capabilities: {},
      frame: (node: CeilingNode, ctx: FrameContext) =>
        ceilingFrame(node, { nodes: ctx.nodes, parent: ctx.parent }),
    } as never)
    const ceiling = CeilingNode.parse({
      id: 'ceiling_wrapped',
      parentId: 'level_wrapped',
      height: 2.5,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
      ],
    })
    const level = LevelNode.parse({ id: 'level_wrapped', children: [ceiling.id] })
    const nodes: Record<string, AnyNode> = { [level.id]: level, [ceiling.id]: ceiling }
    expect(nodeLevelFrame(ceiling.id, nodes, undefined, { planOnly: true })).toEqual(IDENTITY_FRAME)
    expect(nodeLevelFrame(ceiling.id, nodes).position[1]).toBeCloseTo(2.49)
  } finally {
    restore()
  }
})

test('a wall stands on its support with its supportOffset counted once', () => {
  const level = LevelNode.parse({ id: 'level_offset', height: 3 })
  const slab = SlabNode.parse({
    id: 'slab_offset',
    parentId: level.id,
    polygon: [
      [-1, -1],
      [5, -1],
      [5, 1],
      [-1, 1],
    ],
    elevation: 0.15,
  })
  const wall = WallNode.parse({
    id: 'wall_offset',
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
    supportOffset: 0.05,
  })
  const nodes: Record<string, AnyNode> = { [level.id]: level, [slab.id]: slab, [wall.id]: wall }
  // The slab's 0.15 m and the wall's own 0.05 m: the wall system draws its base at 0.2 m.
  expect(nodeLevelFrame(wall.id, nodes).position[1]).toBeCloseTo(0.2, 9)
})

test('a door stands on the higher floor its wall cuts it down to, not at its stored height', () => {
  const level = LevelNode.parse({ id: 'level_seat', height: 3 })
  const floor = (id: string, z0: number, z1: number, elevation: number) =>
    SlabNode.parse({
      id,
      parentId: level.id,
      polygon: [
        [0, z0],
        [4, z0],
        [4, z1],
        [0, z1],
      ],
      elevation,
    })
  // The wall stands on the ground floor; the room behind it is raised 0.15 m.
  const low = floor('slab_low', -4, 0, 0)
  const high = floor('slab_high', 0, 4, 0.15)
  const wall = WallNode.parse({ id: 'wall_seat', parentId: level.id, start: [0, 0], end: [4, 0] })
  const door = DoorNode.parse({
    id: 'door_seat',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1.05, 0],
  })
  const nodes = Object.fromEntries(
    [level, low, high, wall, door].map((node) => [node.id, node]),
  ) as Record<string, AnyNode>
  expect(nodeLevelFrame(wall.id, nodes).position[1]).toBeCloseTo(0, 9)
  const seated = nodeLevelFrame(door.id, nodes).position
  expect([seated[0], seated[2]]).toEqual([2, 0])
  expect(seated[1]).toBeCloseTo(1.2, 9)
  // Plan-only: the plan placement, at the stored height.
  expect(nodeLevelFrame(door.id, nodes, undefined, { planOnly: true }).position[1]).toBe(1.05)
})

for (const id of ['scene-07', 'scene-26']) {
  test(`${id}: walls and their openings stand where the wall system draws them`, async () => {
    const raw = JSON.parse(
      readFileSync(
        new URL(`../lib/__fixtures__/plate-corpus/review/${id}.json`, import.meta.url),
        'utf8',
      ),
    )
    const source = (raw.nodes ?? raw) as Record<string, AnyNode>
    const store = createSceneStore(createSceneEnvironment(id))
    store.getState().setScene(
      source,
      Object.values(source)
        .filter((node) => !node.parentId)
        .map((node) => node.id),
    )
    for (let i = 0; i < 6; i++) await Promise.resolve()
    const nodes = store.getState().nodes as Record<string, AnyNode>
    const grid = createSnapshotSpatialGrid(
      () => nodes,
      (node, scene) => resolveLevelId(node, scene),
    )
    const drift: string[] = []
    for (const node of Object.values(nodes)) {
      if (node.type === 'wall') {
        // The wall system's support, from a support grid over this scene.
        const support = withSpatialGrid(
          () => grid,
          () =>
            activeSpatialGrid().getSlabSupportForWall(
              node.parentId!,
              node.start,
              node.end,
              node.curveOffset ?? 0,
              node.thickness,
              node.supportSlabId,
              undefined,
              node.supportOffset,
              node.justification,
            ),
        )
        const y = nodeLevelFrame(node.id, nodes).position[1]
        if (Math.abs(y - support.elevation) > 1e-9) drift.push(`${node.id}: ${y}`)
      }
      const wall = node.parentId ? nodes[node.parentId] : undefined
      if ((node.type === 'door' || node.type === 'window') && wall?.type === 'wall') {
        if (node.roofSegmentId) continue
        // The hole the wall cuts: the opening's frame is centred on it, its head at the cut's top.
        const cut = getOpeningWallCut(wall, node, nodes)
        const head = getDoorOpeningSize({ ...node, height: node.height ?? 0 }).height
        const y = nodeLevelFrame(node.id, nodes).position[1]
        if (Math.abs(y - (cut.top - head + node.height / 2)) > 1e-9) drift.push(`${node.id}: ${y}`)
      }
    }
    expect(drift).toEqual([])
  })
}

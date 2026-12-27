import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import {
  duplicateNodeOutput,
  duplicateNodeTool,
  moveNodeOutput,
  moveNodeTool,
} from '../agent-tools'
import { isAgentRefusal } from '../agent-tools/refusal'
import { SceneDocument } from '../document/scene-document'
import { frame } from '../procedural-items/spatial'
import { loadPlugin, nodeRegistry } from '../registry/registry'
import { cloneNodesInto, collectSubtree } from '../registry/subtree'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  DoorNode,
  ElementNode,
  FenceNode,
  ItemNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SkylightNode,
  SlabNode,
  StructuralGridNode,
  WallNode,
  WindowNode,
} from '../schema'
import { isElementNode } from '../schema/element-classes'
import { applySceneChanges } from './apply-changes'
import { duplicateNode } from './duplicate-node'
import { AGENT_OPERATIONS } from './index'
import { moveNode } from './move-node'
import type { SceneNodes } from './types'

const context = { activeLevelId: null }

const asset = (extra: Record<string, unknown> = {}) => ({
  id: 'chair',
  name: 'Chair',
  category: 'seating',
  thumbnail: '/items/chair/thumbnail.webp',
  src: '/items/chair/model.glb',
  dimensions: [0.5, 0.9, 0.5] as [number, number, number],
  ...extra,
})

/**
 * One level holding one node per host class: a 6 m wall (z=0) with a door at 1 m, a window at
 * 3 m and a wall shelf at 5 m; a ceiling with a lamp under it; a chair on the floor; a roof
 * segment carrying a skylight in segment-local coordinates.
 */
function scene() {
  const level = LevelNode.parse({ id: 'level_a' })
  const upper = LevelNode.parse({ id: 'level_b', level: 1 })
  const wall = WallNode.parse({
    id: 'wall_a',
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    thickness: 0.2,
    height: 2.5,
    children: ['door_a', 'window_a', 'item_shelf'],
  })
  const door = DoorNode.parse({
    id: 'door_a',
    parentId: wall.id,
    wallId: wall.id,
    position: [1, 1.05, 0],
    width: 0.9,
    height: 2.1,
  })
  const win = WindowNode.parse({
    id: 'window_a',
    parentId: wall.id,
    wallId: wall.id,
    position: [3, 1.25, 0],
    width: 1.2,
    height: 1.0,
  })
  const shelf = ItemNode.parse({
    id: 'item_shelf',
    parentId: wall.id,
    wallId: wall.id,
    wallT: 5 / 6,
    side: 'front',
    position: [5, 1, 0],
    asset: asset({
      id: 'wall-shelf',
      name: 'Wall shelf',
      attachTo: 'wall',
      dimensions: [1, 0.6, 0.3],
    }),
  })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_a',
    parentId: level.id,
    polygon: [
      [0, 0],
      [6, 0],
      [6, 4],
      [0, 4],
    ],
    children: ['item_lamp'],
  })
  const lamp = ItemNode.parse({
    id: 'item_lamp',
    parentId: ceiling.id,
    position: [2, -0.3, 2],
    asset: asset({
      id: 'pendant',
      name: 'Pendant',
      attachTo: 'ceiling',
      dimensions: [0.3, 0.3, 0.3],
    }),
  })
  const chair = ItemNode.parse({
    id: 'item_chair',
    parentId: level.id,
    position: [1, 0, 2],
    rotation: [0, 0, 0],
    asset: asset(),
  })
  const roof = RoofNode.parse({ id: 'roof_a', parentId: level.id, children: ['rseg_a'] })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_a',
    parentId: roof.id,
    children: ['skylight_a'],
  })
  const skylight = SkylightNode.parse({
    id: 'skylight_a',
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [0.5, 0, 0.5],
  })
  const all = [level, upper, wall, door, win, shelf, ceiling, lamp, chair, roof, segment, skylight]
  return Object.fromEntries(all.map((node) => [node.id, node])) as unknown as SceneNodes
}

const refusalCode = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    if (isAgentRefusal(error)) return error.code
    throw error
  }
  throw new Error('expected a refusal')
}

const moved = (nodes: SceneNodes, input: never) => {
  const { result, changes } = moveNode(nodes, input, context)
  return { result, after: applySceneChanges(nodes as never, changes) as SceneNodes }
}

describe('move_node', () => {
  test('is registered once, under the shared contract', () => {
    expect(AGENT_OPERATIONS.move_node).toBe(moveNode)
    expect(moveNodeTool.name).toBe('move_node')
    expect(z.object(moveNodeTool.input).safeParse({ id: 'door_a', by: [1, 0] }).success).toBe(true)
    expect(z.object(moveNodeTool.input).safeParse({ id: 'door_a' }).success).toBe(true)
  })

  test('a door slides along its wall by a plan delta, seated as add_door seats it', () => {
    const { result, after } = moved(scene(), { id: 'door_a', by: [0.5, 0] } as never)
    expect(z.object(moveNodeOutput).strict().parse(result)).toEqual(result)
    expect(result).toMatchObject({ id: 'door_a', host: 'wall', hostId: 'wall_a', clamped: false })
    expect((after.door_a as DoorNode).position).toEqual([1.5, 1.05, 0])
  })

  test('a door moved past the start of its wall clamps onto the wall and says so', () => {
    const { result, after } = moved(scene(), { id: 'door_a', to: [-5, 0] } as never)
    expect(result.clamped).toBe(true)
    // A 0.9 m door: its centre stops half a width from the wall's start.
    expect((after.door_a as DoorNode).position[0]).toBeCloseTo(0.45, 6)
  })

  test('a door with sidelights clamps and overlaps by its whole cutout, not its leaf', () => {
    const wide = scene()
    ;(wide.door_a as DoorNode).sidelightLeft = 0.4
    ;(wide.door_a as DoorNode).sidelightRight = 0.4
    const { result, after } = moved(wide, { id: 'door_a', to: [-5, 0] } as never)
    expect(result.clamped).toBe(true)
    // 0.9 m leaf + two 0.4 m sidelights: the cutout's edge stops at the wall's start.
    expect((after.door_a as DoorNode).position[0]).toBeCloseTo(0.85, 6)
    // The leaf alone would clear the window; the sidelights reach it.
    expect(
      refusalCode(() => moveNode(wide, { id: 'door_a', to: [2.0, 0] } as never, context)),
    ).toBe('opening_overlap')
  })

  test('a door moved onto the window is refused, unless forced as with Alt in the editor', () => {
    expect(
      refusalCode(() => moveNode(scene(), { id: 'door_a', to: [3, 0] } as never, context)),
    ).toBe('opening_overlap')
    const { after } = moved(scene(), { id: 'door_a', to: [3, 0], force: true } as never)
    expect((after.door_a as DoorNode).position[0]).toBe(3)
  })

  test('a window takes a new sill height through y, clamped under the wall top', () => {
    const { result, after } = moved(scene(), { id: 'window_a', by: [0, 0], y: 0.9 } as never)
    expect(result.host).toBe('wall')
    // Sill 0.9 m + half of its 1 m height is its stored centre.
    expect((after.window_a as WindowNode).position).toEqual([3, 1.4, 0])
    const high = moved(scene(), { id: 'window_a', by: [0, 0], y: 2.2 } as never)
    expect(high.result.clamped).toBe(true)
    expect((high.after.window_a as WindowNode).position[1]).toBeCloseTo(2.0, 6)
  })

  test('a wall item slides along the wall, its wallT following, clamped in span and height', () => {
    const { after } = moved(scene(), { id: 'item_shelf', to: [4.3, 0.4], y: 1.2 } as never)
    const shelf = after.item_shelf as ItemNode
    expect(shelf.position[0]).toBeCloseTo(4.3, 6)
    expect(shelf.position[1]).toBe(1.2)
    expect(shelf.wallT).toBeCloseTo(4.3 / 6, 6)
    expect(shelf.wallId).toBe('wall_a')
    expect(shelf.parentId).toBe('wall_a')
  })

  test('a ceiling item moves in plan under its ceiling, keeping its drop', () => {
    const { result, after } = moved(scene(), { id: 'item_lamp', to: [3, 3] } as never)
    expect(result).toMatchObject({ host: 'ceiling', hostId: 'ceiling_a' })
    expect((after.item_lamp as ItemNode).position).toEqual([3, -0.3, 3])
  })

  test('a floor item moves in plan and turns by degrees', () => {
    const { result, after } = moved(scene(), {
      id: 'item_chair',
      by: [1, -0.5],
      rotation: 90,
    } as never)
    expect(result.host).toBe('free')
    const chair = after.item_chair as ItemNode
    expect(chair.position).toEqual([2, 0, 1.5])
    expect(chair.rotation[1]).toBeCloseTo(Math.PI / 2, 9)
  })

  test('a roof piece moves in its segment-local plan, its anchored height kept', () => {
    const { result, after } = moved(scene(), { id: 'skylight_a', by: [0.25, -0.25] } as never)
    expect(result).toMatchObject({ host: 'roof', hostId: 'rseg_a' })
    expect((after.skylight_a as SkylightNode).position).toEqual([0.75, 0, 0.25])
  })

  test('a wall translates by a delta, its openings riding in wall-local seats', () => {
    const { after } = moved(scene(), { id: 'wall_a', by: [0, 2] } as never)
    const wall = after.wall_a as WallNode
    expect(wall.start).toEqual([0, 2])
    expect(wall.end).toEqual([6, 2])
    expect((after.door_a as DoorNode).position).toEqual([1, 1.05, 0])
    expect(
      refusalCode(() => moveNode(scene(), { id: 'wall_a', to: [1, 1] } as never, context)),
    ).toBe('move_to_ambiguous')
  })

  test('what is drawn by its points translates whole, whatever its kind', () => {
    const nodes = scene()
    const slab = SlabNode.parse({
      id: 'slab_yard',
      parentId: 'level_a',
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
      ],
    })
    const fence = FenceNode.parse({
      id: 'fence_yard',
      parentId: 'level_a',
      start: [0, 0],
      end: [3, 0],
    })
    const all = { ...nodes, [slab.id]: slab, [fence.id]: fence }
    const { result, after } = moved(all, { id: slab.id, by: [1, -1] } as never)
    expect(result).toMatchObject({ host: 'level', position: [1, 0, -1] })
    expect((after[slab.id] as SlabNode).polygon).toEqual([
      [1, -1],
      [3, -1],
      [3, 1],
    ])
    expect(
      (moved(all, { id: fence.id, by: [0, 1] } as never).after[fence.id] as FenceNode).end,
    ).toEqual([3, 1])
    expect(refusalCode(() => moveNode(all, { id: fence.id, to: [1, 1] } as never, context))).toBe(
      'move_to_ambiguous',
    )
  })

  test('refusals name what cannot move and what to use instead', () => {
    expect(
      refusalCode(() => moveNode(scene(), { id: 'missing', by: [1, 0] } as never, context)),
    ).toBe('node_not_found')
    expect(
      refusalCode(() => moveNode(scene(), { id: 'level_a', by: [1, 0] } as never, context)),
    ).toBe('node_not_movable')
    expect(refusalCode(() => moveNode(scene(), { id: 'item_chair' } as never, context))).toBe(
      'move_target_required',
    )
    expect(
      refusalCode(() =>
        moveNode(scene(), { id: 'item_chair', to: [1, 1], by: [1, 1] } as never, context),
      ),
    ).toBe('move_target_ambiguous')
    expect(
      refusalCode(() =>
        moveNode(scene(), { id: 'door_a', by: [1, 0], rotation: 90 } as never, context),
      ),
    ).toBe('rotation_not_supported')
    expect(
      refusalCode(() =>
        moveNode(scene(), { id: 'item_chair', by: [1, 0], y: 1 } as never, context),
      ),
    ).toBe('height_not_applicable')
  })

  test('a curved wall refuses its openings, as the editor refuses them there', () => {
    const nodes = scene()
    const curved = { ...nodes, wall_a: { ...(nodes.wall_a as WallNode), curveOffset: 0.5 } }
    expect(
      refusalCode(() => moveNode(curved, { id: 'door_a', by: [1, 0] } as never, context)),
    ).toBe('curved_wall')
  })
})

describe('duplicate_node', () => {
  test('a copied wall keeps the marks of its doors, whatever they read like', () => {
    const nodes = scene()
    const marked = { ...nodes, door_a: { ...nodes.door_a!, mark: 'door_a' } } as typeof nodes
    const { changes } = duplicateNode(marked, { ids: ['wall_a'], offset: [0, 9] }, context)
    const door = changes!.create!.find(({ node }) => node.type === 'door')!.node
    expect(door).toMatchObject({ mark: 'door_a' })
  })

  test('a host of no element class brings its door, on the same storey', () => {
    const restore = nodeRegistry._snapshot()
    void loadPlugin({
      id: 'x:plugin',
      apiVersion: 1,
      kinds: {
        'x:screen': {
          place: { points: ['start', 'end'] },
          surfaceHost: {
            features: () => ['a'],
            evaluate: () => frame([0, 0, 0], [0, 0, 0]),
            opening: { features: () => ['a'], distance: () => 0 },
          },
        },
      },
    })
    const doc = new SceneDocument()
    const local = { origin: 'local', history: 'record' } as const
    const building = BuildingNode.parse({ id: 'building_x' })
    const level = LevelNode.parse({ id: 'level_x', parentId: building.id })
    const screen = {
      id: 'x:screen_a',
      type: 'x:screen',
      object: 'node',
      visible: true,
      metadata: {},
      parentId: level.id,
      children: [],
      start: [0, 0],
      end: [3, 0],
    } as unknown as AnyNode
    const door = DoorNode.parse({ id: 'door_x', parentId: screen.id, position: [1, 1.05, 0] })
    doc.transact(local, (tx) =>
      tx.createNodes([building, level, screen, door].map((node) => ({ node }))),
    )
    const { result, changes } = duplicateNode(
      doc.snapshot().nodes,
      { ids: [screen.id], offset: [0, 2] },
      context,
    )
    expect(result).toMatchObject({ totalCreated: 2 })
    expect(changes!.create!.map(({ node }) => node)).toMatchObject([
      { start: [0, 2], end: [3, 2] },
      { type: 'door', containedIn: level.id },
    ])
    restore()
  })

  test('an offset copy of what is mounted is as far off its surface', () => {
    const building = BuildingNode.parse({ id: 'building_m' })
    const level = LevelNode.parse({ id: 'level_m', parentId: building.id })
    const polygon = [
      [-9, -9],
      [9, -9],
      [9, 9],
      [-9, 9],
    ]
    const ceiling = CeilingNode.parse({ id: 'ceiling_m', parentId: level.id, polygon })
    const wall = WallNode.parse({ id: 'wall_m', parentId: level.id, start: [0, 0], end: [6, 0] })
    const top = { dimensions: [2, 0.7, 1], surface: { height: 0.7 } }
    const table = ItemNode.parse({ id: 'item_t', parentId: level.id, asset: asset(top) })
    for (const [host, attachTo, feature, offset] of [
      [ceiling, 'ceiling', 'underside', 0],
      [ceiling, 'ceiling', 'underside', 0.2],
      [wall, 'wall', 'a', 0],
      [table, undefined, 'top', 0],
    ] as const) {
      const hung = ItemNode.parse({
        id: 'item_hung',
        parentId: host.id,
        asset: asset({ attachTo, dimensions: [0.5, 0.8, 0.5] }),
        surfaceBinding: { target: host.id, feature, u: 0.5, v: 0.2, offset, pose: 'normal' },
      })
      const doc = new SceneDocument()
      doc.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.createNodes([building, level, ceiling, wall, table, hung].map((node) => ({ node }))),
      )
      const stood = doc.get(hung.id) as typeof hung
      if (attachTo === 'ceiling') expect(stood.position[1]).toBeCloseTo(-0.8 - offset)
      const { changes } = duplicateNode(
        doc.snapshot().nodes,
        // What stands on a thing is copied with it.
        { ids: [attachTo ? hung.id : host.id], offset: [0.4, 0] },
        context,
      )
      doc.transact({ origin: 'local', history: 'record' }, (tx) => tx.createNodes(changes!.create!))
      const copy = doc.get(changes!.create!.at(-1)!.node.id as AnyNodeId) as typeof hung
      expect(copy.surfaceBinding!.offset).toBeCloseTo(offset)
      for (const [i, by] of [attachTo ? 0.4 : 0, 0, 0].entries())
        expect(copy.position[i]).toBeCloseTo(stood.position[i]! + by)
    }
  })

  for (const twoAxes of [false, true])
    test(`an offset copy retains its ${twoAxes ? 'two-axis' : 'one-axis'} binding after insertion`, () => {
      const building = BuildingNode.parse({ id: 'building_bound' })
      const level = LevelNode.parse({ id: 'level_bound', parentId: building.id })
      const a = StructuralGridNode.parse({
        id: 'structural-grid_a',
        parentId: level.id,
        start: [1, 2],
        end: [4, 6],
      })
      const b = StructuralGridNode.parse({
        id: 'structural-grid_b',
        parentId: level.id,
        start: [-2, 1],
        end: [3, 1],
      })
      const source = ElementNode.parse({
        id: 'element_bound',
        bimClass: 'building-element-proxy',
        parentId: level.id,
        containedIn: level.id,
        shapeSource: { kind: 'none' },
        base: { target: level.id, offset: 1 },
        planBinding: {
          primary: { target: a.id, offset: 2 },
          ...(twoAxes ? { secondary: { target: b.id, offset: 3 } } : { along: 3 }),
        },
      })
      const doc = new SceneDocument()
      const local = { origin: 'local', history: 'record' } as const
      doc.transact(local, (tx) =>
        tx.createNodes([building, level, a, b, source].map((node) => ({ node }))),
      )
      const before = structuredClone(doc.get(source.id) as ElementNode)
      const { changes } = duplicateNode(
        doc.snapshot().nodes,
        { ids: [source.id], offset: [4, -2] },
        context,
      )
      const copyId = changes!.create![0]!.node.id
      doc.transact(local, (tx) => tx.createNodes(changes!.create!))
      const copy = doc.get(copyId) as ElementNode
      expect(copy.position[0]).toBeCloseTo(before.position[0] + 4)
      expect(copy.position[2]).toBeCloseTo(before.position[2] - 2)
      expect(copy.position[1]).toBe(1)
      expect(copy.planBinding?.primary.target).toBe(a.id)
      expect(copy.planBinding?.primary.offset).toBeCloseTo(-2.4)
      if (twoAxes) {
        expect(copy.planBinding?.secondary?.target).toBe(b.id)
        expect(copy.planBinding?.secondary?.offset).toBeCloseTo(1)
      } else expect(copy.planBinding?.along).toBeCloseTo(3.8)
      expect(doc.get(source.id)).toEqual(before)
      doc.transact(local, (tx) => tx.updateNode(a.id, { start: [3, 2], end: [6, 6] }))
      expect((doc.get(copyId) as ElementNode).position).not.toEqual(copy.position)
    })

  test('is registered once, under the shared contract', () => {
    expect(AGENT_OPERATIONS.duplicate_node).toBe(duplicateNode)
    expect(duplicateNodeTool.name).toBe('duplicate_node')
    expect(z.object(duplicateNodeTool.input).safeParse({ ids: ['door_a'] }).success).toBe(true)
  })

  test('a cycle above the floor does not prevent a single copy', () => {
    const nodes = scene()
    let reads = 0
    Object.defineProperty(nodes.level_a, 'parentId', {
      get() {
        if (++reads > 100) throw new Error('Unbounded duplicate parent walk')
        return 'level_a'
      },
    })
    const { result } = duplicateNode(nodes, { ids: ['item_chair'] } as never, context)
    expect(result.copies).toHaveLength(1)
  })

  test('a floor item copy is the node the editor duplicate makes: same fields, fresh id', () => {
    const nodes = scene()
    const { result, changes } = duplicateNode(nodes, { ids: ['item_chair'] } as never, context)
    expect(z.object(duplicateNodeOutput).strict().parse(result)).toEqual(result)
    const after = applySceneChanges(nodes as never, changes) as SceneNodes
    const copyId = (result.copies as { copyId: string }[])[0]?.copyId ?? ''
    // The editor's own duplicate path (duplicateWithoutMove) is collectSubtree + cloneNodesInto.
    const subtree = collectSubtree(nodes as Record<AnyNodeId, AnyNode>, 'item_chair' as AnyNodeId)
    if (!subtree) throw new Error('chair subtree missing')
    const editorClone = cloneNodesInto([subtree.root, ...subtree.descendants], {
      rootId: 'item_chair' as AnyNodeId,
      parentId: 'level_a' as AnyNodeId,
    }).nodes[0] as AnyNode
    const { id: _agentId, ...agentRest } = after[copyId] as AnyNode
    const { id: _editorId, ...editorRest } = editorClone
    expect(agentRest).toEqual(editorRest)
    expect(copyId).not.toBe('item_chair')
  })

  test('a wall copy carries its openings and shelf, hosted on the copy, offset as one', () => {
    const nodes = scene()
    const { result, changes } = duplicateNode(
      nodes,
      { ids: ['wall_a'], offset: [0, 3] } as never,
      context,
    )
    const after = applySceneChanges(nodes as never, changes) as SceneNodes
    const copyId = (result.copies as { copyId: string }[])[0]?.copyId ?? ''
    const wall = after[copyId] as WallNode
    expect(wall.start).toEqual([0, 3])
    expect(wall.end).toEqual([6, 3])
    expect(wall.children).toHaveLength(3)
    for (const childId of wall.children) {
      const child = after[childId] as DoorNode
      expect(child.parentId).toBe(copyId)
      expect(child.wallId).toBe(copyId)
    }
    expect(result.totalCreated).toBe(4)
  })

  test('a window copy stays on the same wall, offset along it', () => {
    const nodes = scene()
    const { result, changes } = duplicateNode(
      nodes,
      { ids: ['window_a'], offset: [1.4, 0] } as never,
      context,
    )
    const after = applySceneChanges(nodes as never, changes) as SceneNodes
    const copyId = (result.copies as { copyId: string }[])[0]?.copyId ?? ''
    const copy = after[copyId] as WindowNode
    expect(copy.parentId).toBe('wall_a')
    expect(copy.wallId).toBe('wall_a')
    expect(copy.position[0]).toBeCloseTo(4.4, 6)
    expect((after.wall_a as WallNode).children).toContain(copyId)
  })

  test('a ceiling lamp and a skylight copy onto their same hosts', () => {
    const nodes = scene()
    const { result, changes } = duplicateNode(
      nodes,
      { ids: ['item_lamp', 'skylight_a'], offset: [1, 0] } as never,
      context,
    )
    const after = applySceneChanges(nodes as never, changes) as SceneNodes
    const copies = result.copies as { sourceId: string; copyId: string }[]
    const lamp = after[copies.find((c) => c.sourceId === 'item_lamp')?.copyId ?? ''] as ItemNode
    const sky = after[copies.find((c) => c.sourceId === 'skylight_a')?.copyId ?? ''] as SkylightNode
    expect(lamp.parentId).toBe('ceiling_a')
    expect(lamp.position).toEqual([3, -0.3, 2])
    expect(sky.parentId).toBe('rseg_a')
    expect(sky.roofSegmentId).toBe('rseg_a')
    expect(sky.position).toEqual([1.5, 0, 0.5])
  })

  test('a selection copies across a level; a hosted root refuses the move', () => {
    const nodes = scene()
    const { result, changes } = duplicateNode(
      nodes,
      { ids: ['wall_a', 'item_chair'], targetLevelId: 'level_b' } as never,
      context,
    )
    const after = applySceneChanges(nodes as never, changes) as SceneNodes
    for (const copy of result.copies as { copyId: string }[]) {
      expect((after[copy.copyId] as AnyNode).parentId).toBe('level_b')
    }
    expect(
      refusalCode(() =>
        duplicateNode(nodes, { ids: ['door_a'], targetLevelId: 'level_b' } as never, context),
      ),
    ).toBe('hosted_root_level')
  })

  test('an id inside another copied subtree is skipped, not copied twice', () => {
    const { result } = duplicateNode(scene(), { ids: ['wall_a', 'door_a'] } as never, context)
    expect(result.skippedIds).toEqual(['door_a'])
    expect((result.copies as unknown[]).length).toBe(1)
  })

  test('refusals: unknown id, a level, and a roof each name their own tool', () => {
    expect(refusalCode(() => duplicateNode(scene(), { ids: ['missing'] } as never, context))).toBe(
      'node_not_found',
    )
    expect(refusalCode(() => duplicateNode(scene(), { ids: ['level_a'] } as never, context))).toBe(
      'duplicate_not_supported',
    )
    expect(refusalCode(() => duplicateNode(scene(), { ids: ['roof_a'] } as never, context))).toBe(
      'duplicate_not_supported',
    )
  })
})

test('moving an entry door refuses a transom above its resolved wall ceiling, even with force', () => {
  for (const planeBound of [false, true]) {
    const nodes = scene()
    ;(nodes.door_a as DoorNode).transomHeight = 1
    if (planeBound) delete (nodes.wall_a as WallNode).height
    expect(
      refusalCode(() =>
        moveNode(nodes, { id: 'door_a', by: [0.1, 0], force: true } as never, context),
      ),
    ).toBe('wall_too_low')
  }
})

test('duplicate_node preserves same-building targets and freezes targets outside the destination', () => {
  const a = BuildingNode.parse({ id: 'building_copy_a' }),
    b = BuildingNode.parse({ id: 'building_copy_b' })
  const level = LevelNode.parse({ id: 'level_copy_a', parentId: a.id }),
    target = LevelNode.parse({ id: 'level_copy_b', parentId: b.id })
  const axis = StructuralGridNode.parse({
    id: 'structural-grid_copy',
    parentId: level.id,
    start: [0, 0],
    end: [10, 0],
  })
  const node = ElementNode.parse({
    id: 'element_copy',
    bimClass: 'building-element-proxy',
    containedIn: level.id,
    parentId: level.id,
    position: [2, 1, 3],
    shapeSource: { kind: 'none' },
    planBinding: { primary: { target: axis.id, offset: 3, value: 3 }, along: 2 },
  })
  const nodes = Object.fromEntries([a, b, level, target, axis, node].map((n) => [n.id, n]))
  const internal = duplicateNode(
    nodes,
    { ids: [node.id, axis.id], targetLevelId: target.id },
    context,
  ).changes!.create!
  const follower = internal.find(({ node: copy }) => isElementNode(copy))!.node as ElementNode
  const copiedAxis = internal.find(({ node: copy }) => copy.type === 'structural-grid')!.node
  expect(follower.planBinding?.primary.target).toBe(copiedAxis.id)
  for (const outside of [false, true]) {
    const result = duplicateNode(
      nodes,
      { ids: [node.id], ...(outside ? { targetLevelId: target.id } : {}) },
      context,
    )
    const copy = result.changes!.create![0]!.node as ElementNode
    expect(copy.planBinding?.primary.target).toBe(outside ? undefined : axis.id)
    expect(copy.position).toEqual([2, 1, 3])
  }
})

test('a hosted copy keeps its parent when the wall or roof segment has a script shape', () => {
  const nodes = scene()
  const child = 'item_shelf'
  for (const host of ['wall_a', 'rseg_a']) {
    const graph = {
      ...nodes,
      [child]: { ...nodes[child], parentId: host },
      [host]: {
        type: nodes[host]!.type,
        id: host,
        containedIn: 'level_a',
        parentId: 'level_a',
        shapeSource: { kind: 'script' },
        children: [child],
      },
    } as SceneNodes
    const { changes } = duplicateNode(graph, { ids: [child] } as never, context)
    expect(changes!.create?.map(({ node }) => node.parentId)).toEqual([host])
  }
})

test('moving an automatic door refuses an operator box the wall is too low for', () => {
  for (const mounting of ['reveal', 'face'] as const) {
    const nodes = scene()
    Object.assign(nodes.door_a as DoorNode, {
      doorType: 'sliding',
      slidingStyle: 'single',
      leafCount: 1,
      operator: 'exposed',
      operatorHeight: 0.45,
      mounting,
    })
    expect(
      refusalCode(() =>
        moveNode(nodes, { id: 'door_a', by: [0.1, 0], force: true } as never, context),
      ),
    ).toBe('wall_too_low')
    ;(nodes.door_a as DoorNode).operatorHeight = 0.3
    expect(() =>
      moveNode(nodes, { id: 'door_a', by: [0.1, 0], force: true } as never, context),
    ).not.toThrow()
  }
})

test('moving an automatic door counts its transom once in its headroom', () => {
  // 2.1 m leaves under a 2.5 m wall: a 0.3 m transom makes a 2.4 m cutout, and the box on the face
  // tops out at 2.1 + 0.05 lap + 0.15 = 2.3 m, so the door needs 2.4 m, not 2.6 m.
  for (const [mounting, transomHeight] of [
    ['face', 0.3],
    ['face', undefined],
    ['reveal', 0.2],
  ] as const) {
    const nodes = scene()
    Object.assign(nodes.door_a as DoorNode, {
      doorType: 'sliding',
      slidingStyle: 'single',
      leafCount: 1,
      operator: 'exposed',
      mounting,
      transomHeight,
    })
    const { after } = moved(nodes, { id: 'door_a', by: [0.5, 0] } as never)
    expect((after.door_a as DoorNode).position[0]).toBeCloseTo(1.5, 9)
    expect((after.door_a as DoorNode).transomHeight).toBe(transomHeight)
  }
})

test('moving next to a face-mounted door keeps clear of its operator box', () => {
  // 2.1 m leaves: the box on the face runs 2.15–2.3 m high, over the leaf and the wall it parks on.
  const nodes = scene()
  Object.assign(nodes.door_a as DoorNode, {
    doorType: 'sliding',
    slidingStyle: 'single',
    leafCount: 1,
    slideDirection: 'right',
    operator: 'exposed',
    mounting: 'face',
  })
  const wall = nodes.wall_a as WallNode
  delete nodes.window_a
  wall.children = wall.children.filter((id) => id !== 'window_a')
  nodes.window_band = WindowNode.parse({
    id: 'window_band',
    parentId: wall.id,
    wallId: wall.id,
    position: [4, 2.23, 0],
    width: 0.4,
    height: 0.1,
  })
  wall.children.push('window_band')
  const window = (by: number) => () =>
    moveNode(nodes, { id: 'window_band', by: [by, 0] } as never, context)
  // Over the cutout, and beside it over the parked leaf.
  expect(refusalCode(window(-3))).toBe('opening_overlap')
  expect(refusalCode(window(-1.6))).toBe('opening_overlap')
  expect(window(-0.5)).not.toThrow()
  // The door brought under the window refuses the same way.
  expect(refusalCode(() => moveNode(nodes, { id: 'door_a', by: [2.6, 0] } as never, context))).toBe(
    'opening_overlap',
  )
  // The refusal names the box, whichever side brings it.
  const message = (run: () => unknown) => {
    try {
      run()
    } catch (error) {
      return (error as Error).message
    }
    return ''
  }
  expect(message(window(-1.6))).toContain('overlap what door door_a carries over its head (')
  expect(
    message(() => moveNode(nodes, { id: 'door_a', by: [2.6, 0] } as never, context)),
  ).toContain('overlap window window_band with what it carries over its head (')
  // In the reveal the box stays in the cutout's head, under 2.25 m: beside it is clear.
  ;(nodes.door_a as DoorNode).mounting = 'reveal'
  expect(window(-1.6)).not.toThrow()
})

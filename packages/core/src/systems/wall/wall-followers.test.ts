import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  ClassElementNode,
  ItemNode,
  LevelNode,
  SlabNode,
  WallNode,
} from '../../schema'
import useScene from '../../store/use-scene'
import { planWallMerge } from './wall-merge'
import { planWallDivision } from './wall-operations'
import { findOpenWallEnds, planJoinOpenWallEnd } from './wall-topology'

const level = LevelNode.parse({ id: 'level_ground' })
const wall = (id: string, start: number[], end: number[]) =>
  WallNode.parse({ id, parentId: level.id, start, end, thickness: 0.2 })
const follower = (w: WallNode, u: number) =>
  ItemNode.parse({
    parentId: level.id,
    asset: {
      id: 'shelf',
      category: 'cabinet',
      name: 'Shelf',
      src: 'asset://shelf',
      thumbnail: '',
      dimensions: [0.4, 0.6, 1.2],
    },
    surfaceBinding: {
      target: w.id,
      feature: 'a',
      u,
      v: 1,
      pose: 'normal',
      wallYaw: Math.PI / 2,
      offset: 0.2,
    },
  })
const outlet = (w: WallNode, u: number) =>
  ClassElementNode.parse({
    id: 'outlet_test',
    type: 'outlet',
    containedIn: level.id,
    parentId: level.id,
    surfaceBinding: { target: w.id, feature: 'b', u, v: 0.4, pose: 'normal', offset: 0.02 },
  })
let saved: ReturnType<typeof useScene.getState>
const raf = globalThis.requestAnimationFrame
const caf = globalThis.cancelAnimationFrame
beforeEach(() => {
  saved = useScene.getState()
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
})
afterEach(() => {
  useScene.setState(saved)
  globalThis.requestAnimationFrame = raf
  globalThis.cancelAnimationFrame = caf
})
function seed(...parts: AnyNode[]) {
  const parent = { ...level, children: parts.map((n) => n.id) }
  useScene.setState({
    nodes: Object.fromEntries([parent, ...parts].map((n) => [n.id, n])) as Record<
      AnyNodeId,
      AnyNode
    >,
    rootNodeIds: [level.id],
    readOnly: false,
  })
}
const scene = () => useScene.getState()
const read = (id: AnyNodeId) => scene().nodes[id] as ItemNode

test('a split rehosts surface followers as level siblings, including the retained first piece', () => {
  const host = wall('wall_host', [0, 0], [8, 0])
  const a = follower(host, 1),
    b = outlet(host, 6)
  seed(host, a, b)
  const { changes } = planWallDivision(scene().nodes, host.id, 3)
  scene().applyNodeChanges(changes)
  const next = changes.create[0]!.node
  expect(read(a.id).surfaceBinding).toEqual(a.surfaceBinding)
  expect(read(b.id).surfaceBinding).toEqual({ ...b.surfaceBinding, target: next.id, u: 3 })
  expect(read(b.id).parentId).toBe(level.id)
  expect((scene().nodes[next.id] as WallNode).children).toEqual([])
  scene().updateNode(next.id, { end: [3, 5] })
  expect(read(b.id).position[2]).toBeCloseTo(3)
})
test('a split respects the width of an off-axis cabinet along the wall', () => {
  const host = wall('wall_host', [0, 0], [8, 0])
  seed(host, follower(host, 3))
  expect(() => planWallDivision(scene().nodes, host.id, 3.45)).toThrow('mounted objects')
})
test('a merge rebases the kept wall and reverses the absorbed surface without flipping its object', () => {
  const kept = wall('wall_a', [4, 0], [8, 0])
  const removed = wall('wall_b', [4, 0], [0, 0])
  const a = follower(kept, 2),
    b = outlet(removed, 1)
  seed(kept, removed, a, b)
  const before = read(b.id)
  const plan = planWallMerge(scene().nodes, [kept.id, removed.id])
  expect(plan.wallId).toBe(kept.id)
  scene().applyNodeChanges(plan.changes)
  expect(read(a.id).surfaceBinding?.u).toBeCloseTo(6)
  expect(read(b.id).surfaceBinding).toEqual({
    ...b.surfaceBinding,
    target: kept.id,
    u: 3,
    feature: 'a',
  })
  expect(read(b.id).parentId).toBe(level.id)
  for (let i = 0; i < 3; i++) expect(read(b.id).position[i]).toBeCloseTo(before.position[i]!)
})
test('a corner repair reprojects a mount after extending the start of a wall', () => {
  const host = wall('wall_host', [0, 0], [4, 0])
  const source = wall('wall_source', [2, 0.2], [2, 3])
  const lamp = follower(source, 1)
  seed(host, source, lamp)
  const open = findOpenWallEnds(scene().nodes, level.id).find(
    (n) => n.wallId === source.id && n.end === 'start',
  )!
  const result = planJoinOpenWallEnd(scene().nodes, open)
  expect(result.ok).toBe(true)
  if (!result.ok) return
  scene().applyNodeChanges(result.plan.changes)
  expect(read(lamp.id).surfaceBinding?.u).toBeCloseTo(1.2)
  expect(read(lamp.id).position[2]).toBeCloseTo(1.2)
})

test('existing end overhang does not block a cut through a clear part of the wall', () => {
  const host = wall('wall_host', [0, 0], [8, 0])
  const cabinet = follower(host, 7.40044)
  seed(host, cabinet)
  const { changes } = planWallDivision(scene().nodes, host.id, 3)
  scene().applyNodeChanges(changes)
  expect(read(cabinet.id).surfaceBinding?.u).toBeCloseTo(4.40044, 6)
})

test('the world height of a fixture survives a split and rejoin across a slab step', () => {
  const host = wall('wall_host', [0, 0], [8, 0])
  const slab = (x: number, end: number, elevation: number) =>
    SlabNode.parse({
      parentId: level.id,
      polygon: [
        [x, -2],
        [end, -2],
        [end, 2],
        [x, 2],
      ],
      elevation,
    })
  const a = follower(host, 1)
  const b = outlet(host, 7)
  seed(host, a, b, slab(-1, 5, 0.012), slab(5, 9, 0.09))
  const prev = [read(a.id).position[1], read(b.id).position[1]]
  const { changes } = planWallDivision(scene().nodes, host.id, 5)
  scene().applyNodeChanges(changes)
  const heights = () => [read(a.id).position[1], read(b.id).position[1]]
  expect(read(a.id).surfaceBinding!.v - a.surfaceBinding!.v).not.toBeCloseTo(
    read(b.id).surfaceBinding!.v - b.surfaceBinding!.v,
    5,
  )
  expect(heights()[0]).toBeCloseTo(prev[0]!, 6)
  expect(heights()[1]).toBeCloseTo(prev[1]!, 6)
  const plan = planWallMerge(scene().nodes, [host.id, changes.create[0]!.node.id])
  scene().applyNodeChanges(plan.changes)
  expect(heights()[0]).toBeCloseTo(prev[0]!, 6)
  expect(heights()[1]).toBeCloseTo(prev[1]!, 6)
})

test('reversing a wall preserves the world pose of an angled shelf on either face', () => {
  const kept = wall('wall_a', [4, 0], [8, 0])
  const removed = wall('wall_b', [4, 0], [0, 0])
  for (const feature of ['a', 'b'] as const) {
    const shelf = follower(removed, 2)
    seed(kept, removed, shelf)
    // The mount's yaw is relative to the outward face. The face swap already
    // accounts for reversal of the wall tangent, so a second turn is incorrect.
    scene().updateNode(shelf.id, {
      surfaceBinding: { ...shelf.surfaceBinding!, feature, u: 1.8, wallYaw: -Math.PI / 3 },
    })
    const before = read(shelf.id)
    expect(before.position[0]).toBeCloseTo(2.2)
    scene().applyNodeChanges(planWallMerge(scene().nodes, [kept.id, removed.id]).changes)
    const after = read(shelf.id)
    for (let i = 0; i < 3; i++) {
      expect(after.position[i]).toBeCloseTo(before.position[i]!)
      expect(Math.sin(after.rotation[i]!)).toBeCloseTo(Math.sin(before.rotation[i]!))
      expect(Math.cos(after.rotation[i]!)).toBeCloseTo(Math.cos(before.rotation[i]!))
    }
  }
})

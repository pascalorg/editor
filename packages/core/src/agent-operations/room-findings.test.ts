import { expect, test } from 'bun:test'
import { reconcileSceneStructure } from '../lib/structure-reconcile'
import { type AnyNode, generateId, SlabNode, WallNode } from '../schema'
import { building, level, ROOM, scene } from './__fixtures__/verify-scene-cases'
import { applySceneChanges } from './apply-changes'
import { createRoom } from './create-room'
import { AGENT_OPERATIONS } from './index'

const reconcile = (nodes: Record<string, AnyNode>, previousNodes?: Record<string, AnyNode>) =>
  reconcileSceneStructure({ nodes, previousNodes, mintId: (kind) => generateId(kind) })
    .nodes as Record<string, AnyNode>

const issues = (nodes: Record<string, AnyNode>) =>
  (
    AGENT_OPERATIONS.verify_scene(nodes, {}, { activeLevelId: null }).result as {
      issues: { type: string; zoneId?: string }[]
    }
  ).issues

// The life of a room as the editor and both agent surfaces run it: the reconciler derives the room
// from its walls, and marks it open when a wall goes. verify_scene reads that, as check_rooms did.
test('a room the reconciler derived, then opened when a wall went, is reported not enclosed', () => {
  const walls = ROOM.map((start, i) =>
    WallNode.parse({
      id: `wall_life_${i}`,
      parentId: 'level_0',
      start,
      end: ROOM[(i + 1) % ROOM.length],
      height: 2.5,
    }),
  )
  const built = reconcile(scene(building(), level('level_0', 0), ...walls).nodes as never)
  const room = Object.values(built).find((node) => node.type === 'zone')
  expect(room).toMatchObject({ spaceRole: 'room', autoFromWalls: true })
  expect(issues(built).map((issue) => issue.type)).not.toContain('room_not_enclosed')

  const { wall_life_2: _gone, ...rest } = built
  const level0 = rest.level_0 as AnyNode & { children: string[] }
  const opened = reconcile(
    { ...rest, level_0: { ...level0, children: level0.children.filter((id) => id !== _gone!.id) } },
    built,
  )
  expect(opened[room!.id]).toMatchObject({ enclosureStatus: 'open' })
  expect(issues(opened)).toContainEqual(
    expect.objectContaining({ type: 'room_not_enclosed', zoneId: room!.id }),
  )
})

test('a separate slab duplicating the room floor is reported, including after the native plate is deleted', () => {
  const parentId = 'level_0'
  const walls = ROOM.map((start, i) =>
    WallNode.parse({
      id: `wall_floor_${i}`,
      parentId,
      start,
      end: ROOM[(i + 1) % ROOM.length],
    }),
  )
  const built = reconcile(scene(building(), level(parentId, 0), ...walls).nodes as never)
  const plate = Object.values(built).find(
    (node) => node.type === 'slab' && node.plateRole === 'base',
  )
  if (plate?.type !== 'slab') throw new Error('Expected the reconciled room floor')
  const manual = SlabNode.parse({
    id: 'slab_manual',
    parentId,
    polygon: ROOM,
    elevation: plate.elevation,
  })
  const withSlab = scene(...Object.values(built), manual).nodes as Record<string, AnyNode>
  expect(issues(withSlab)).toContainEqual(
    expect.objectContaining({
      type: 'slab_floor_overlap',
      nodeIds: expect.arrayContaining([plate.id, manual.id]),
    }),
  )
  const { [plate.id]: _deleted, ...rest } = withSlab
  const optedOut = reconcile(rest, withSlab)
  expect(optedOut[plate.zoneIds![0]!]).toMatchObject({ hasFloor: false })
  expect(issues(optedOut)).toContainEqual(
    expect.objectContaining({
      type: 'room_floor_replaced',
      zoneId: plate.zoneIds![0],
    }),
  )
})

test('coplanar manual slabs need positive shared area, excluding holes, other storeys and hidden slabs', () => {
  const slab = (id: string, extra = {}) =>
    SlabNode.parse({
      id,
      parentId: 'level_0',
      polygon: ROOM,
      ...extra,
    })
  const a = slab('slab_a', {
    polygon: [
      [-1, -1],
      [5, -1],
      [5, 4],
      [-1, 4],
    ],
    holes: [ROOM],
  })
  const b = slab('slab_b')
  const c = slab('slab_c')
  const graph = scene(
    building(),
    level('level_0', 0),
    level('level_1', 1),
    a,
    b,
    c,
    slab('slab_upper', { parentId: 'level_1' }),
    slab('slab_hidden', { visible: false }),
    slab('slab_raised', { elevation: 1 }),
  )
  expect(issues(graph.nodes as never).filter((i) => i.type === 'slab_floor_overlap')).toEqual([
    expect.objectContaining({ nodeIds: [b.id, c.id], area: 12 }),
  ])
})

test('create_room returns its native floor id and flags an existing coplanar house slab', () => {
  const parentId = 'level_0'
  const manual = SlabNode.parse({ id: 'slab_drawn', parentId, polygon: ROOM })
  const before = scene(building(), level(parentId, 0), manual).nodes as Record<string, AnyNode>
  const outcome = createRoom(
    before,
    { name: 'Living / Dining', polygon: ROOM },
    { activeLevelId: parentId },
  )
  const after = reconcile(applySceneChanges(before, outcome.changes!))
  const result = outcome.afterReconcile!(after).result
  expect(after[String(result.slabId)]).toMatchObject({
    plateRole: 'base',
    zoneIds: [result.zoneId],
  })
  expect(result.warnings).toContainEqual(expect.objectContaining({ type: 'slab_floor_overlap' }))
})

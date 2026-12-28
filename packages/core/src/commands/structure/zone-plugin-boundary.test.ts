import { afterAll, beforeAll, expect, test } from 'bun:test'
import { loadPlugin, nodeRegistry } from '../../registry/registry'
import type { Plugin } from '../../registry/types'
import { type AnyNode, DoorNode, LevelNode, WallNode, ZoneNode } from '../../schema'
import { duplicateZone, transformZone } from './index'
import {
  applyToScratch,
  type StructureNodes,
  type StructurePlan,
  structureChangeBatch,
} from './shared'

// A room of three walls and a partition of a plugin, with a door in it: what stands in the
// partition goes with it as it does with a wall.

let restore: () => void
beforeAll(async () => {
  restore = nodeRegistry._snapshot()
  await loadPlugin({
    id: 'test:glazed',
    apiVersion: 1,
    kinds: {
      'test:pane': {
        boundsRooms: 'body',
        surfaceHost: {
          features: () => ['a'],
          evaluate: () => ({ position: [0, 0, 0], axes: [] }) as never,
          opening: { features: () => ['a'], distance: () => 0 },
        },
      },
    },
  } satisfies Plugin)
})
afterAll(() => restore())

const parentId = 'level_1'
const wall = (id: string, start: [number, number], end: [number, number]) =>
  WallNode.parse({ id: `wall_${id}`, parentId, start, end, thickness: 0.1 })
const pane = (id: string, x: number, z: number) => ({
  ...{ object: 'node', id: `test:pane_${id}`, type: 'test:pane', parentId, visible: true },
  ...{ metadata: {}, children: [`door_${id}`], start: [x, z], end: [x + 4, z] },
})
const doorOn = (id: string, at: number) =>
  DoorNode.parse({
    ...{ id: `door_${id}`, parentId: `test:pane_${id}`, containedIn: parentId, width: 0.8 },
    position: [at, 1, 0],
    hostedBy: { hostId: `test:pane_${id}`, surfaceId: 'a', cutMode: 'through' },
    surfaceBinding: {
      target: `test:pane_${id}`,
      feature: 'a',
      u: at,
      v: 1,
      offset: 0,
      pose: 'normal',
    },
  })
const record = (...nodes: unknown[]) =>
  Object.fromEntries((nodes as AnyNode[]).map((node) => [node.id, node])) as StructureNodes

const room = [
  pane('1', 0, 0),
  doorOn('1', 3),
  wall('e', [4, 0], [4, 3]),
  wall('n', [4, 3], [0, 3]),
  wall('w', [0, 3], [0, 0]),
]
const zone = ZoneNode.parse({
  ...{ id: 'zone_1', parentId, name: 'Office', spaceRole: 'room' },
  polygon: [
    [0, 0],
    [4, 0],
    [4, 3],
    [0, 3],
  ],
  boundaryWallIds: ['test:pane_1', 'wall_e', 'wall_n', 'wall_w'],
})
const scene = (...more: unknown[]) => {
  const nodes = record(...room, zone, ...more)
  const children = Object.values(nodes).flatMap((node) =>
    node.parentId === parentId ? [node.id] : [],
  )
  return { ...nodes, ...record(LevelNode.parse({ id: parentId, children })) }
}

const mint = () => {
  let i = 0
  return (kind: string) => `${kind}_new${++i}`
}
const after = (nodes: StructureNodes, plan: StructurePlan) => {
  expect(plan.conflicts).toBeUndefined()
  return applyToScratch(nodes, structureChangeBatch(plan.changes))
}
/** Where each door stands on the level, and whether everything it says of its host agrees. */
const doors = (nodes: StructureNodes) =>
  Object.values(nodes).flatMap((node) => {
    if (node.type !== 'door') return []
    const host = nodes[node.parentId!] as unknown as ReturnType<typeof pane>
    expect(host.children).toEqual([node.id])
    expect(node.hostedBy?.hostId as string).toBe(host.id)
    expect(node.surfaceBinding?.target as string).toBe(host.id)
    expect(node.surfaceBinding?.u).toBeCloseTo(node.position[0])
    return [[host.start[0]! + node.position[0], host.start[1]!, node.position[0]]]
  })

test('a copied room has the door of its partition', () => {
  const nodes = scene()
  const plan = duplicateZone(nodes, { zoneId: zone.id, translate: [8, 0], mintId: mint() })
  expect(doors(after(nodes, plan))).toEqual([
    [3, 0, 3],
    [11, 0, 3],
  ])
})

test('a wall that divides the partition leaves the door on the piece it stands in', () => {
  const nodes = scene(wall('across', [2, 9], [2, 11]))
  const plan = transformZone(nodes, { zoneId: zone.id, translate: [0, 10], mintId: mint() })
  expect(doors(after(nodes, plan))).toEqual([[3, 10, 1]])
})

test('a wall that would go through the door stops the room, as in a wall', () => {
  const nodes = scene(wall('across', [3, 9], [3, 11]))
  const plan = transformZone(nodes, { zoneId: zone.id, translate: [0, 10], mintId: mint() })
  expect(plan.conflicts?.[0]).toMatchObject({ code: 'occupied-split' })
})

test('a room moved off a partition it shares in part leaves with its door', () => {
  // Its neighbour stands behind the first two metres.
  const nodes = scene(
    wall('s1', [0, 0], [0, -3]),
    wall('s2', [0, -3], [2, -3]),
    wall('s3', [2, -3], [2, 0]),
  )
  const plan = transformZone(nodes, { zoneId: zone.id, translate: [0, 10], mintId: mint() })
  expect(doors(after(nodes, plan))).toEqual([[3, 10, 1]])
})

for (const own of [true, false])
  test(`a partition put on another keeps the door of ${own ? 'its own' : 'the other'}`, () => {
    const nodes = scene(
      { ...pane('2', 0, 10), children: own ? [] : ['door_2'] },
      ...(own ? [] : [doorOn('2', 1)]),
    )
    const bare = own
      ? nodes
      : { ...nodes, 'test:pane_1': { ...nodes['test:pane_1']!, children: [] } }
    if (!own) delete (bare as Record<string, AnyNode>).door_1
    const plan = transformZone(bare as StructureNodes, {
      ...{ zoneId: zone.id, translate: [0, 10], mintId: mint() },
    })
    expect(doors(after(bare as StructureNodes, plan))).toEqual([own ? [3, 10, 3] : [1, 10, 1]])
  })

test('two partitions with doors do not become one', () => {
  const nodes = scene(pane('2', 0, 10), doorOn('2', 1))
  const plan = transformZone(nodes, { zoneId: zone.id, translate: [0, 10], mintId: mint() })
  expect(plan.conflicts?.[0]).toMatchObject({ code: 'occupied-boundary' })
})

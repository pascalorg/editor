import { afterEach, expect, test } from 'bun:test'
import {
  closeLiveScene,
  openLiveScene,
  settle,
  snapshotOf,
} from '../../runtime/__fixtures__/live-scene'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  generateId,
  LevelNode,
  WallNode,
  type ZoneNode,
} from '../../schema'
import useScene from '../../store/use-scene'
import { divideZone } from './divide-zone'
import { mergeZones } from './merge-zones'
import type { StructurePlan } from './shared'
import { transformZone } from './transform-zone'

type Point = [number, number]
const nodes = () => useScene.getState().nodes
const upstairs = () =>
  Object.values(nodes()).filter(
    (node): node is ZoneNode => node.type === 'zone' && node.parentId === 'level_1',
  )
const apply = async ({ changes, conflicts }: StructurePlan) => {
  expect(conflicts ?? []).toEqual([])
  useScene.getState().applyNodeChanges({
    create: changes.flatMap((change) =>
      change.op === 'create'
        ? [{ node: change.node, parentId: change.node.parentId as AnyNodeId }]
        : [],
    ),
    delete: changes.flatMap((change) => (change.op === 'delete' ? [change.id as AnyNodeId] : [])),
  })
  await settle()
}

afterEach(closeLiveScene)

/** Two storeys inside the walls of the lower one, which rise to the top of the upper. */
async function house() {
  const level = (id: string, index: number) => ({
    ...LevelNode.parse({ id, level: index, height: 2.7 }),
    parentId: 'building_1',
  })
  const building = BuildingNode.parse({ id: 'building_1', children: ['level_0', 'level_1'] })
  const list = [building, level('level_0', 0), level('level_1', 1)]
  await openLiveScene(
    snapshotOf({
      nodes: Object.fromEntries(list.map((node) => [node.id, node])),
      rootNodeIds: ['building_1'],
    }),
  )
  const ring: Point[] = [
    [-5, -4],
    [5, -4],
    [5, 4],
    [-5, 4],
  ]
  const top = { target: 'level_1', feature: 'top', offset: 0 }
  useScene.getState().createNodes(
    ring.map((start, i) => ({
      node: WallNode.parse({ id: `wall_${i}`, start, end: ring[(i + 1) % 4], top }) as AnyNode,
      parentId: 'level_0' as AnyNodeId,
    })),
  )
  await settle()
  expect(upstairs()).toHaveLength(1)
}

test('a room between walls of the storey below is divided and made one again', async () => {
  await house()
  const path: Point[] = [
    [0, -4],
    [0, 4],
  ]
  await apply(divideZone(nodes(), { zoneId: upstairs()[0]!.id, path, mintId: generateId }))
  const [a, b] = upstairs()
  expect(upstairs()).toHaveLength(2)
  await apply(mergeZones(nodes(), { zoneIds: [a!.id, b!.id] }))
  expect(upstairs()).toHaveLength(1)
})

test('it does not move off with the walls of the room below', async () => {
  await house()
  const [room] = upstairs()
  const plan = transformZone(nodes(), { zoneId: room!.id, translate: [1, 0], mintId: generateId })
  expect(plan.changes).toEqual([])
  expect(plan.conflicts).toHaveLength(1)
})

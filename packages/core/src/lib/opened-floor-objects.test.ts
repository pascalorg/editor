import { afterEach, expect, test } from 'bun:test'
import {
  closeLiveScene,
  openLiveScene,
  settle,
  snapshotOf,
} from '../runtime/__fixtures__/live-scene'
import {
  type AnyNode,
  type AnyNodeId,
  BlockNode,
  BuildingNode,
  ColumnNode,
  LevelNode,
  SeparatorNode,
  ShelfNode,
  type SlabNode,
  WallNode,
} from '../schema'
import useScene from '../store/use-scene'

type Point = [number, number]
const nodes = () => useScene.getState().nodes
const of = <N extends AnyNode>(type: N['type'], parentId: string) =>
  Object.values(nodes()).filter(
    (node): node is N => node.type === type && node.parentId === parentId,
  )
const around = <N>(n: number, make: (start: Point, end: Point, i: number) => N) => {
  const ring: Point[] = [
    [-n, -n],
    [n, -n],
    [n, n],
    [-n, n],
  ]
  return ring.map((start, i) => make(start, ring[(i + 1) % 4]!, i))
}

afterEach(closeLiveScene)

/** A room below that takes the floor over it and gives it back, by hand and not by undo. */
async function openAndClose(walled: boolean) {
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
  const scene = useScene.getState()
  scene.createNodes([
    ...around(4, (start, end, i) => ({
      node: WallNode.parse({ id: `wall_${i}`, start, end, thickness: 0.1 }) as AnyNode,
      parentId: 'level_0' as AnyNodeId,
    })),
    ...around(3, (start, end, i) => ({
      node: (walled
        ? WallNode.parse({ id: `wall_up_${i}`, start, end, thickness: 0.1 })
        : SeparatorNode.parse({ id: `separator_${i}`, start, end })) as AnyNode,
      parentId: 'level_1' as AnyNodeId,
    })),
  ])
  await settle()
  const [floor] = of<SlabNode>('slab', 'level_1')
  const on = (u: number, offset: number) => ({
    position: [u, floor!.elevation + offset, 1],
    surfaceBinding: { target: floor!.id, feature: 'top', u, v: 1, offset, pose: 'normal' },
  })
  const things = [
    ShelfNode.parse({ id: 'shelf_1', ...on(-1, 0) }),
    BlockNode.parse({ id: 'block_1', ...on(0, 0) }),
    ColumnNode.parse({ id: 'column_1', ...on(1, 0) }),
    BlockNode.parse({ id: 'block_up', ...on(2, 0.5) }),
  ]
  scene.createNodes(things.map((node) => ({ node, parentId: 'level_1' as AnyNodeId })))
  await settle()
  const read = () => things.map(({ id }) => nodes()[id as AnyNodeId] as (typeof things)[number])
  const [before, [room]] = [read(), of('zone', 'level_0')]
  scene.updateNode(room!.id, { top: { value: 5 } } as Partial<AnyNode>)
  await settle()
  const left = of<SlabNode>('slab', 'level_1').length
  scene.updateNode(room!.id, { top: undefined } as Partial<AnyNode>)
  await settle()
  expect(of<SlabNode>('slab', 'level_1')).toHaveLength(1)
  return { before, left, after: read() }
}

test('things on a floor that is opened between its walls stay on it', async () => {
  const { before, left, after } = await openAndClose(true)
  expect(left).toBe(1)
  expect(after).toEqual(before)
})

test('things on a floor that goes are as high over the one that comes back', async () => {
  const { left, after } = await openAndClose(false)
  expect(left).toBe(0)
  // Not on a surface any more, each is placed over the floor under it.
  expect(after.map((node) => node.surfaceBinding)).toEqual(after.map(() => undefined))
  for (const [i, height] of [0, 0, 0, 0.5].entries())
    expect(after[i]!.position[1]).toBeCloseTo(height, 6)
})

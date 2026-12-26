import { afterEach, expect, test } from 'bun:test'
import { duplicateLevel } from '../agent-operations'
import {
  closeLiveScene,
  openLiveScene,
  settle,
  snapshotOf,
} from '../runtime/__fixtures__/live-scene'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ColumnNode,
  LevelNode,
  SeparatorNode,
  type SlabNode,
  StairNode,
  StairSegmentNode,
  WallNode,
} from '../schema'
import useScene from '../store/use-scene'

type Point = [number, number]
const nodes = () => useScene.getState().nodes
const on = <N extends AnyNode>(type: N['type'], parentId: string) =>
  Object.values(nodes()).filter(
    (node): node is N => node.type === type && node.parentId === parentId,
  )
const stairOn = (levelId: string) => on<StairNode>('stair', levelId)[0]!

afterEach(closeLiveScene)

/** A room on the ground floor with a stair to the storey over it, and a post. */
async function house(edge: 'wall' | 'separator') {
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
  const ground = (node: unknown) => ({ node: node as AnyNode, parentId: 'level_0' as AnyNodeId })
  const ring: Point[] = [
    [-5, -4],
    [5, -4],
    [5, 4],
    [-5, 4],
  ]
  const { createNodes } = useScene.getState()
  createNodes(
    ring.map((start, i) => {
      const line = { id: `${edge}_${i}`, start, end: ring[(i + 1) % 4] }
      return ground(edge === 'wall' ? WallNode.parse(line) : SeparatorNode.parse(line))
    }),
  )
  await settle()
  const [floor] = on<SlabNode>('slab', 'level_0')
  const support = { supportSlabId: floor!.id, supportedBy: { nodeId: floor!.id } }
  createNodes([
    ground(
      StairNode.parse({
        ...{ id: 'stair_1', position: [-2, 0, 0], children: ['sseg_1'], ...support },
        ...{ fromLevelId: 'level_0', toLevelId: 'level_1', slabOpeningMode: 'destination' },
      }),
    ),
    {
      node: StairSegmentNode.parse({ id: 'sseg_1' }) as AnyNode,
      parentId: 'stair_1' as AnyNodeId,
    },
    ground(ColumnNode.parse({ id: 'column_1', position: [3, 0, 2], ...support })),
  ])
  await settle()
}

async function duplicate(position: 'above' | 'below') {
  const { changes, result } = duplicateLevel(
    nodes(),
    { levelId: 'level_0', position },
    {} as never,
  ) as never as { changes: never; result: { newLevelId: string } }
  useScene.getState().applyNodeChanges(changes)
  await settle()
  return result.newLevelId
}

test('a stair goes up to the copy put over its storey, and the copy of it to the next', async () => {
  await house('wall')
  const before = nodes()
  const copy = await duplicate('above')
  expect(stairOn('level_0')).toMatchObject({ toLevelId: copy, top: { target: copy } })
  expect(stairOn(copy)).toMatchObject({ toLevelId: 'level_1', top: { target: 'level_1' } })
  expect(on<SlabNode>('slab', copy)[0]!.holes).toHaveLength(1)
  useScene.temporal.getState().undo()
  await settle()
  expect(nodes()).toEqual(before)
})

test('a stair goes where it went over a copy put below, whose own comes up to it', async () => {
  await house('wall')
  const copy = await duplicate('below')
  expect(stairOn('level_0')).toMatchObject({ toLevelId: 'level_1' })
  expect(stairOn(copy)).toMatchObject({ toLevelId: 'level_0', top: { target: 'level_0' } })
})

test('a storey is copied over a high room that leaves the copy no floor to stand on', async () => {
  await house('separator')
  const [room] = on('zone', 'level_0')
  useScene.getState().updateNode(room!.id, { top: { value: 5.5 } } as Partial<AnyNode>)
  await settle()
  const copy = await duplicate('above')
  expect(on('slab', copy)).toHaveLength(0)
  expect(stairOn(copy).supportSlabId).toBeUndefined()
  expect(stairOn(copy).base).toMatchObject({ target: copy })
  for (const post of on<ColumnNode>('column', copy)) expect(post.supportedBy).toBeUndefined()
})

import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DoorNode,
  LevelNode,
  SeparatorNode,
  WallNode,
} from '../../schema'
import { generateId } from '../../schema/base'
import type { Collection } from '../../schema/collections'
import useScene from '../../store/use-scene'
import { initializeWallLayout } from '../../systems/wall/wall-authoring'
import { tapOnMovedWall } from '../../systems/wall/wall-follow'
import { reconcileStructureWithStableIds } from '../../utils/structure-id'
import { withPlannedIds } from './planned-ids'
import { setWallGeometry } from './set-wall-geometry'
import { planWallLines, readWallLevel, wallEdit } from './wall-edit'

const LEVEL = 'level_edit'
type At = [number, number]
const wall = (id: string, start: At, end: At, extra: object = {}) =>
  WallNode.parse({ id: `wall_${id}`, parentId: LEVEL, start, end, ...extra })
const scene = (walls: WallNode[], extra: AnyNode[] = [], join = true) => {
  if (join) initializeWallLayout(walls)
  const own = [...walls, ...extra]
  const level = LevelNode.parse({ id: LEVEL, children: walls.map(({ id }) => id) })
  return Object.fromEntries([level, ...own].map((node) => [node.id, node])) as Record<
    AnyNodeId,
    AnyNode
  >
}
const moved = (nodes: Record<AnyNodeId, AnyNode>, to: Record<string, [At, At]>) =>
  planWallLines(
    readWallLevel(nodes, LEVEL),
    new Map(Object.entries(to).map(([id, [start, end]]) => [`wall_${id}`, { start, end }])),
  )
const written = ({ changes }: ReturnType<typeof moved>, id: string) =>
  changes.update.find((entry) => entry.id === `wall_${id}`)?.data as Partial<WallNode> | undefined

describe('what joined walls do', () => {
  test('one held at both ends by moved walls has both ends moved', () => {
    const nodes = scene([
      wall('a', [0, 0], [4, 0]),
      wall('b', [0, 3], [4, 3]),
      wall('rung', [2, 0], [2, 3]),
    ])
    const plan = moved(nodes, {
      a: [
        [1, 0],
        [5, 0],
      ],
      b: [
        [1, 3],
        [5, 3],
      ],
    })
    expect(written(plan, 'rung')).toMatchObject({ start: [3, 0], end: [3, 3] })
  })

  test('rounding alone carries no wall along', () => {
    const old = wall('host', [0.1, 0.2], [7.3, 0.2])
    const turned = { ...old, start: [0.1 + 1e-13, 0.2], end: [7.3 + 1e-13, 0.2] } as WallNode
    expect(tapOnMovedWall(old, turned, [3.1, 0.2])).toBeNull()
  })

  test('one that ends on a wall held at both ends goes where that wall ends up', () => {
    // The brace starts on the base and ends on the post, which the base carries too.
    const nodes = scene([
      wall('base', [0, 0], [4, 0]),
      wall('brace', [2, 0], [0.5, 2]),
      wall('post', [0.5, 0], [0.5, 3]),
      wall('sub', [1.25, 1], [6, 1]),
    ])
    const plan = moved(nodes, {
      base: [
        [1, 0],
        [5, 0],
      ],
    })
    const { start, end } = written(plan, 'brace')!
    expect(start).toEqual([3, 0])
    expect(end![0]).toBeCloseTo(0.5 + 1 / 3, 9)
    expect(written(plan, 'sub')!.start![0]).toBeCloseTo((start![0] + end![0]) / 2, 9)
  })

  test('an end near a corner stays open where joining would turn it off a wall that ends on it', () => {
    const nodes = scene([
      wall('side', [0, 6], [0, 0]),
      wall('front', [0, 0], [-3, 0]),
      wall('tap', [1, -0.02], [1, 3]),
      wall('free', [8, 0], [10, 0]),
    ])
    const plan = moved(nodes, {
      free: [
        [-0.03, -0.02],
        [1.97, -0.02],
      ],
    })
    expect(written(plan, 'free')).toMatchObject({ start: [-0.03, -0.02], end: [1.97, -0.02] })
    expect(plan.stuck).toBeNull()
  })
})

test('a door that already ran past the end comes back onto a wall whose length changes at all', () => {
  const door = DoorNode.parse({
    id: 'door_over',
    parentId: 'wall_a',
    wallId: 'wall_a',
    position: [3.7, 1.05, 0],
    width: 0.9,
  })
  const nodes = scene([wall('a', [0, 0], [4, 0], { children: [door.id] })], [door])
  const turned: [At, At] = [
    [0.1, 0.2],
    [1.1699953144983495, 4.054232741668772],
  ]
  expect(Math.hypot(turned[1][0] - 0.1, turned[1][1] - 0.2)).not.toBe(4)
  const { changes, stuck } = moved(nodes, { a: turned })
  expect(stuck).toBeNull()
  const { position } = changes.update.find(({ id }) => id === door.id)!.data as DoorNode
  expect(position[0]).toBeCloseTo(3.55, 6)
})

test('planned again, an edit makes the same nodes, and never one the scene has', () => {
  const ids = (nodes: Record<string, unknown>) =>
    withPlannedIds(nodes, () => [generateId('wall'), generateId('wall')])
  const [first, second] = ids({})
  expect(ids({})).toEqual([first!, second!])
  const next = ids({ [first!]: true })
  expect(next).not.toContain(first)
  expect(new Set(next).size).toBe(2)
})

test('what refers to a wall is asked of the collections given, and else of those open', () => {
  // The short wall between two in line is pressed to nothing.
  const nodes = scene([
    wall('a', [0, 0], [4, 0]),
    wall('return', [4, 0], [4, 1]),
    wall('b', [4, 1], [8, 1]),
  ])
  const lights = { id: 'collection_a', name: 'Lights', nodeIds: ['wall_return'] } as Collection
  const press = (collections?: Record<string, Collection>) =>
    setWallGeometry(nodes, {
      wallId: 'wall_b',
      start: [4, 0],
      end: [8, 0],
      collections,
      mintId: generateId,
    }).conflicts
  const refused = [expect.objectContaining({ nodeIds: ['collection_a'] })]
  const { nodes: before, collections } = useScene.getState()
  try {
    expect(press()).toBeUndefined()
    expect(press({ collection_a: lights })).toEqual(refused)
    useScene.setState({ nodes, collections: { collection_a: lights } })
    expect(press()).toEqual(refused)
    expect(press({})).toBeUndefined()
  } finally {
    useScene.setState({ nodes: before, collections })
  }
})

test('the same walls put there with something else beside them are planned anew', () => {
  // `slant` and the invisible wall close the room; the return is pressed to nothing.
  const divider = SeparatorNode.parse({
    id: 'separator_a',
    parentId: LEVEL,
    start: [5, 1],
    end: [9, 1],
  })
  const walls = [
    wall('front', [0, 0], [5, 0]),
    wall('return', [5, 0], [5, 1]),
    wall('side', [5, 1], [5, 5]),
    wall('back', [5, 5], [10, 5]),
    wall('slant', [10, 5], [9, 1]),
  ]
  const nodes = reconcileStructureWithStableIds({ nodes: scene(walls, [divider]) }).nodes as Record<
    AnyNodeId,
    AnyNode
  >
  expect(Object.values(nodes).filter(({ type }) => type === 'zone')).toHaveLength(1)
  const except = new Set(['wall_front', divider.id])
  const to = new Map([['wall_front', { start: [0, 1] as At, end: [5, 1] as At }]])
  const plan = (level: ReturnType<typeof readWallLevel>, z: number) =>
    planWallLines(level, to, {
      except,
      also: [{ id: divider.id, data: { start: [5, z], end: [9, z] } }],
    }).stuck
  const level = readWallLevel(nodes, LEVEL)
  expect(plan(level, 1)).toBeNull()
  expect(plan(readWallLevel(nodes, LEVEL), 2)).not.toBeNull()
  expect(plan(level, 2)).not.toBeNull()
})

test('a jog planned twice is one wall', () => {
  const nodes = scene([wall('a', [0, 0], [4, 0]), wall('b', [4, 0], [8, 0])])
  const jogs = () => {
    const level = readWallLevel(nodes, LEVEL)
    const { changes, stuck } = planWallLines(
      level,
      new Map([['wall_a', { start: [0, 1] as At, end: [4, 1] as At }]]),
    )
    return wallEdit(level, changes, { stuck }).changes.create.map(({ node }) => node.id)
  }
  expect(jogs()).toHaveLength(1)
  expect(jogs()).toEqual(jogs())
})

test('a wall divided right at a door jamb keeps the door within its piece', () => {
  // The jamb is 5 thousandths of a millimetre past where the wall is cut.
  const door = DoorNode.parse({
    id: 'door_jamb',
    parentId: 'wall_top',
    wallId: 'wall_top',
    position: [1.600005, 1.05, 0],
    width: 0.8,
  })
  const nodes = scene(
    [wall('top', [0, 3], [4, 3], { children: [door.id] }), wall('part', [2, 0], [2, 1])],
    [door],
  )
  const { changes } = moved(nodes, {
    part: [
      [2, 0],
      [2, 3],
    ],
  })
  expect(changes.create).toHaveLength(1)
  const top = changes.update.find(({ id }) => id === 'wall_top')!.data as WallNode
  const data = changes.update.find(({ id }) => id === door.id)!.data as DoorNode
  expect(top.end[0]).toBeCloseTo(2, 9)
  expect(data.position[0] + 0.4).toBeLessThanOrEqual(top.end[0] + 1e-9)
})

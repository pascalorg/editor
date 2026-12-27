import { expect, test } from 'bun:test'
import type { GeometryContext } from '../../registry/types'
import { type AnyNode, BuildingNode, ElevatorNode, LevelNode, WallNode } from '../../schema'
import { floorplanLevelNodes, prepareFloorplanLevel } from './levels'

const building = BuildingNode.parse({ id: 'building_plan' })
const levels = [0, 1, 2].map((level) =>
  LevelNode.parse({ id: `level_plan_${level}`, parentId: building.id, level, height: 2.5 }),
)
const top = { target: 'level_plan_1', feature: 'top', offset: 0, value: 5 }

test('the tree of a storey holds what crosses it from another storey, never what the building owns', () => {
  const shaft = ElevatorNode.parse({
    id: 'elevator_plan',
    parentId: building.id,
    fromLevelId: levels[0]!.id,
    toLevelId: levels[1]!.id,
    base: { target: levels[0]!.id, feature: 'elevation', offset: 0, value: 0 },
    top,
  })
  const wall = WallNode.parse({
    id: 'wall_plan',
    parentId: levels[0]!.id,
    start: [0, 0],
    end: [4, 0],
    height: 5,
    top,
  })
  const nodes = Object.fromEntries(
    [
      { ...building, children: [...levels.map(({ id }) => id), shaft.id] },
      { ...levels[0]!, children: [wall.id] },
      levels[1]!,
      levels[2]!,
      shaft,
      wall,
    ].map((node) => [node.id, node]),
  ) as Record<string, AnyNode>
  const drawn = levels.map(({ id }) => floorplanLevelNodes(nodes, id).map((node) => node.id))
  expect(drawn).toEqual([
    [levels[0]!.id, wall.id],
    [levels[1]!.id, wall.id],
    [levels[2]!.id],
  ] as never)
})

test('a detached floor plan does not enumerate the scene for each wall and refreshes between passes', () => {
  const walls = Array.from({ length: 40 }, (_, i) =>
    WallNode.parse({
      id: `wall_${i}`,
      parentId: 'level_main',
      start: [i, 0],
      end: [i, 1],
    }),
  )
  const level = LevelNode.parse({ id: 'level_main', children: walls.map((w) => w.id) })
  let scans = 0
  const nodes = new Proxy<Record<string, AnyNode>>(
    Object.fromEntries([level, ...walls].map((n) => [n.id, n])),
    {
      ownKeys(target) {
        scans++
        return Reflect.ownKeys(target)
      },
    },
  )
  const ctx = { children: [], siblings: [], parent: level } as unknown as GeometryContext
  function render() {
    const { entries, context } = prepareFloorplanLevel(nodes, level.id)
    const start = scans
    const result = entries
      .filter((n) => n.type === 'wall')
      .map((n) => context(ctx, n).siblings.map((s) => s.id))
    expect(scans - start).toBe(0)
    return result
  }
  expect(render()[0]).toEqual(walls.slice(1).map((w) => w.id))
  nodes[level.id] = { ...level, children: level.children.slice(0, 2) }
  expect(render()).toEqual([[walls[1]!.id], [walls[0]!.id]])
})

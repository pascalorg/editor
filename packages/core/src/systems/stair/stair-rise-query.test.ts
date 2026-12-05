import { expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  LevelNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
} from '../../schema'
import { resolveStairTotalRise, syncStairRises } from './stair-rise-query'

test('a single flight restores the exact target rise after floor-normalized height and repeated level writes', () => {
  const level = LevelNode.parse({ height: 2.5 })
  const stair = StairNode.parse({ parentId: level.id })
  const segment = StairSegmentNode.parse({ parentId: stair.id, height: 2.45 })
  level.children = [stair.id]
  stair.children = [segment.id]
  let nodes: Record<string, AnyNode> = Object.fromEntries(
    [level, stair, segment].map((node) => [node.id, node]),
  )
  for (const height of [2.5, 4, 2.5, 4, 2.5]) {
    nodes = { ...nodes, [level.id]: { ...level, height } }
    const updates = syncStairRises(nodes)
    expect(updates).toEqual([{ id: segment.id, data: { height } }])
    nodes = {
      ...nodes,
      [segment.id]: {
        ...segment,
        ...(updates[0]!.data as Partial<StairSegmentNode>),
      } as StairSegmentNode,
    }
    expect(syncStairRises(nodes)).toEqual([])
  }
})

test('resolveStairTotalRise includes destination base-plate elevation even when the stair opening cuts a hole at arrival', () => {
  const building = BuildingNode.parse({})
  const ground = LevelNode.parse({ parentId: building.id, level: 0, height: 3 })
  const upper = LevelNode.parse({ parentId: building.id, level: 1, height: 3 })
  const upperPlate = SlabNode.parse({
    parentId: upper.id,
    plateRole: 'base',
    elevation: 0.2,
    polygon: [
      [-5, -5],
      [5, -5],
      [5, 5],
      [-5, 5],
    ],
    holes: [
      [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ],
    ],
  })
  const stair = StairNode.parse({
    parentId: ground.id,
    position: [0, 0, 0],
  })
  const segment = StairSegmentNode.parse({ parentId: stair.id, height: 3, length: 2 })
  building.children = [ground.id, upper.id]
  ground.children = [stair.id]
  upper.children = [upperPlate.id]
  stair.children = [segment.id]

  const nodes: Record<string, AnyNode> = Object.fromEntries(
    [building, ground, upper, upperPlate, stair, segment].map((node) => [node.id, node]),
  )

  expect(resolveStairTotalRise(stair, nodes)).toBeCloseTo(3.2, 6)
})

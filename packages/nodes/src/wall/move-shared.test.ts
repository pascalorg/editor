import { expect, test } from 'bun:test'
import { bridgeWalls, type WallMoveBridgePlan, WallNode } from '@pascal-app/core'

test('bridge duplicate detection ignores identical wall segments on other levels', () => {
  const source = WallNode.parse({
    id: 'wall_source',
    parentId: 'level_lower',
    start: [0, 0],
    end: [4, 0],
  })
  const stackedWall = WallNode.parse({
    id: 'wall_stacked',
    parentId: 'level_upper',
    start: [0, 0],
    end: [0, 1],
  })
  const bridgePlans: Array<WallMoveBridgePlan<WallNode>> = [
    {
      wall: source,
      originalPoint: [0, 0],
      movedEndpoint: 'start',
    },
  ]

  const bridges = bridgeWalls(bridgePlans, { start: [0, 1], end: [4, 1] }, [source, stackedWall])

  expect(bridges).toHaveLength(1)
  expect(bridges[0]).toMatchObject({ parentId: source.parentId, start: [0, 0], end: [0, 1] })
})

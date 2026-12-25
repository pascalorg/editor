import { expect, test } from 'bun:test'
import { WallNode } from '../schema'
import { getWallMidpointHandlePoint } from '../systems/wall/wall-curve'
import { openingHostPlanDistance } from './opening-placement'

test('the plan distance to a curved wall is to its arc, not to its chord', () => {
  // Turned a quarter: its own space runs along the chord from its start.
  const wall = WallNode.parse({ start: [2, 0], end: [2, 6], curveOffset: 1.5 })
  const middle = getWallMidpointHandlePoint(wall)
  const own: [number, number, number] = [middle.y, 0, -(middle.x - 2)]
  expect(Math.abs(own[2])).toBeCloseTo(1.5, 6)
  expect(openingHostPlanDistance(wall, own)).toBeCloseTo(0, 6)
  expect(openingHostPlanDistance(wall, [3, 0, 0])).toBeCloseTo(1.5, 6)
  expect(openingHostPlanDistance({ ...wall, curveOffset: 0 }, [3, 0, 0.4])).toBeCloseTo(0.4, 6)
})

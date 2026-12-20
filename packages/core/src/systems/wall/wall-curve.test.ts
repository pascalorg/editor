import { describe, expect, test } from 'bun:test'
import { getWallCurveFrameAt, getWallCurveStationAtPoint } from './wall-curve'

describe('getWallCurveStationAtPoint', () => {
  test.each([1, -1])(
    'clamps a point past either end of a curved wall to that end (offset %d)',
    (curveOffset) => {
      const wall = {
        start: [0, 0] as [number, number],
        end: [4, 0] as [number, number],
        curveOffset,
      }
      const start = getWallCurveFrameAt(wall, 0)
      const end = getWallCurveFrameAt(wall, 1)
      const mid = getWallCurveFrameAt(wall, 0.3)
      const reach = 0.05

      expect(
        getWallCurveStationAtPoint(wall, [
          start.point.x - start.tangent.x * reach,
          start.point.y - start.tangent.y * reach,
        ]),
      ).toBe(0)
      expect(
        getWallCurveStationAtPoint(wall, [
          end.point.x + end.tangent.x * reach,
          end.point.y + end.tangent.y * reach,
        ]),
      ).toBe(1)
      expect(getWallCurveStationAtPoint(wall, [mid.point.x, mid.point.y])).toBeCloseTo(0.3, 6)
    },
  )
})

import { expect, test } from 'bun:test'
import { surfaceCoordinates } from '../../intent/surface-charts'
import { surfaceBoundary } from '../../intent/surface-placement'
import { WallNode } from '../../schema'
import {
  getWallArcData,
  getWallCurveFrameAt,
  getWallCurveLength,
  getWallCurveStationAtPoint,
} from './wall-curve'

// Walls that start on every side of their centre, bent both ways, on the 5 cm grid. In some, rounding
// puts the start just before the start.
const walls = Array.from({ length: 400 }, (_, i) => {
  const start: [number, number] = [((i * 37) % 200) / 20 - 5, ((i * 53) % 160) / 20 - 4]
  const end: [number, number] = [
    start[0] + 1 + ((i * 7) % 90) / 20,
    start[1] + ((i * 11) % 80) / 20,
  ]
  return WallNode.parse(
    i % 4 > 1
      ? { start, end, curveOffset: i % 2 ? 0.45 : -0.45 }
      : { start: end, end: start, curveOffset: i % 2 ? 0.45 : -0.45 },
  )
})

test('a point of a curved wall is read back where it is, its two ends too', () => {
  for (const wall of walls)
    for (const t of [0, 0.25, 0.5, 1]) {
      const { point } = getWallCurveFrameAt(wall, t)
      expect(getWallCurveStationAtPoint(wall, [point.x, point.y])).toBeCloseTo(t, 9)
    }
})

test('a face of a curved wall is as long as the wall', () => {
  for (const wall of walls)
    for (const face of ['a', 'b']) {
      const along = surfaceBoundary(wall, face).map(
        (point) => surfaceCoordinates(wall, face, point, () => undefined).u,
      )
      expect(Math.min(...along)).toBeCloseTo(0, 6)
      expect(Math.max(...along)).toBeCloseTo(getWallCurveLength(wall), 6)
    }
})

test('a point past an end of a curved wall belongs to that end', () => {
  for (const wall of walls) {
    const { center, radius, startAngle, delta, direction } = getWallArcData(wall)!
    const at = (angle: number) =>
      [center.x + radius * Math.cos(angle), center.y + radius * Math.sin(angle)] as const
    expect(getWallCurveStationAtPoint(wall, at(startAngle - 0.1 * direction))).toBe(0)
    expect(getWallCurveStationAtPoint(wall, at(startAngle + delta + 0.1 * direction))).toBe(1)
  }
})

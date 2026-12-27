import { expect, test } from 'bun:test'
import { FittedRoofSurface } from './roof-segment'

test('a fitted outline cannot carry an unbounded scan in the editable graph', () => {
  const triangle = {
    width: 1,
    depth: 1,
    positions: [0, 0, 0, 1, 0, 0, 0, 0, 1],
    indices: [0, 1, 2],
  }
  expect(FittedRoofSurface.safeParse(triangle).success).toBe(true)
  expect(
    FittedRoofSurface.safeParse({ ...triangle, positions: Array(60003).fill(0) }).success,
  ).toBe(false)
  expect(FittedRoofSurface.safeParse({ ...triangle, indices: [0, 1, 3] }).success).toBe(false)
})

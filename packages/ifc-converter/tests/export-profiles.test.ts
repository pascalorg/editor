import { expect, test } from 'bun:test'
import { cleanRing, orientRing, signedArea, type Vec2 } from '../src/export/ifc-model'

test('keeps a small IFC profile and its winding at survey coordinates', () => {
  const x = 500_000
  const y = 6_000_000
  const side = 0.01
  const ring: Vec2[] = [
    [x, y],
    [x + side, y],
    [x + side, y + side],
    [x, y + side],
  ]
  const clockwise = [...ring].reverse()

  expect(cleanRing(ring)).toEqual(ring)
  expect(signedArea(ring)).toBeCloseTo(side ** 2, 10)
  expect(signedArea(clockwise)).toBeCloseTo(-(side ** 2), 10)
  expect(orientRing(ring, true)).toEqual(ring)
  expect(orientRing(ring, false)).toEqual(clockwise)
})

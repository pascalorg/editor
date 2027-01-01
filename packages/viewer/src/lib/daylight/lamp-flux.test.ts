import { expect, test } from 'bun:test'
import { Color, Vector3 } from 'three'
import { balanceLamps, capLampBounce, lampBounceScale, roomSurfaces } from './lamp-flux'

const square: [number, number][] = [
  [0, 0],
  [10, 0],
  [10, 10],
  [0, 10],
]
const room = (height: number) => ({
  enclosed: true,
  area: 100,
  centroid: new Vector3(5, 0, 5),
  ceilingY: height,
  surfaces: roomSurfaces(100, square, height),
  zone: { polygon: square },
})
const stack = Array.from({ length: 10 }, () => ({ intensity: 14 }))

/** The mean irradiance on every surface of the shaft: direct light plus the drawn bounce. */
function drawn(height: number, tiered: boolean) {
  const shaft = room(height)
  const { surfaces, scale } = balanceLamps([shaft], stack, tiered)
  const flux = stack.reduce((sum, l) => sum + 4 * Math.PI * l.intensity * scale, 0)
  const bounce = flux * lampBounceScale(surfaces)
  return {
    direct: (0.6 * flux) / shaft.surfaces,
    bounce: capLampBounce(new Color(bounce, bounce, bounce), bounce).r,
  }
}

test('a 150 m atrium is metered at the light its walls receive, and its lamps stay as warm', () => {
  const { lampE, meterE, scale } = balanceLamps([room(150)], stack, true)
  expect(lampE).toBeGreaterThan(0.9)
  // Balanced against the whole shaft instead, the same lamps would keep their full intensity but
  // draw a tenth of this bounce.
  expect(scale).toBeCloseTo(0.456, 2)
  expect(meterE).toBeLessThan(0.3)
  const { direct, bounce } = drawn(150, true)
  expect(meterE).toBeGreaterThan(direct)
  expect(meterE).toBeLessThan(direct + bounce)
  expect(meterE / (direct + bounce)).toBeGreaterThan(0.85)
})

test('the meter leaves ordinary rooms and every other tier exactly as they were', () => {
  for (const [height, tiered] of [
    [2.7, true],
    [8, true],
    [2.7, false],
    [150, false],
  ] as const) {
    const { lampE, meterE, surfaces } = balanceLamps([room(height)], stack, tiered)
    expect(meterE).toBe(lampE)
    expect(surfaces).toBe(room(height).surfaces)
  }
})

test('the meter falls steadily as an atrium grows, with no step at the band', () => {
  let previous = balanceLamps([room(8)], stack, true).meterE
  for (let height = 8.5; height <= 160; height += 0.5) {
    const { meterE } = balanceLamps([room(height)], stack, true)
    expect(meterE).toBeLessThan(previous)
    expect(previous - meterE).toBeLessThan(0.06)
    previous = meterE
  }
})

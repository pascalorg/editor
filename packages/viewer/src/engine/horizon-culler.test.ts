import { expect, test } from 'bun:test'
import { buildTerrainHorizon, HorizonCuller, type HorizonOccluder } from './horizon-culler'

function point(x: number, y: number, z: number) {
  return { x, y, z }
}

const eye = point(0, 3, 0)
const options = { bins: 73, maxRange: 150, steps: 30 }
const wall = { min: point(10, 0, -6), max: point(12, 9, 6), solid: true, opaque: true }

test('a skyline requires complete coverage in angle, depth and both elevation bounds', () => {
  const h = new HorizonCuller(options).stampOpaqueOccluders(eye, [wall])
  const hidden = (min: typeof eye, max: typeof eye) => h.isBoxOccludedByHorizon(min, max, eye)
  expect(hidden(point(20, 0, -2), point(24, 7, 2))).toBe(true)
  expect(hidden(point(10, 0, 0), point(24, 7, 2))).toBe(false)
  expect(hidden(point(20, 0, -2), point(24, 20, 2))).toBe(false)
  expect(hidden(point(20, -5, -2), point(24, 7, 2))).toBe(false)
  expect(hidden(point(20, 0, -2), point(24, 7, 14))).toBe(false)
  expect(hidden(point(-1, 0, -1), point(1, 1, 1))).toBe(false)
  expect(hidden(point(20, 0, 0), point(19, 1, 1))).toBe(false)
  expect(hidden(point(20, 0, 0), point(21, Number.NaN, 1))).toBe(false)
  expect(h.isBoxOccludedByHorizon(wall.min, wall.max, eye)).toBe(false)
  h.stampOpaqueOccluders(eye, [wall, { ...wall, min: point(10, 14, -6), max: point(12, 24, 6) }])
  expect(hidden(point(20, 15, 0), point(21, 16, 1))).toBe(false)
})

test('the range minimum catches a gap between hidden corners, including across the seam', () => {
  for (const sign of [-1, 1]) {
    const x = sign === 1 ? 10 : -12
    const h = new HorizonCuller({ ...options, bins: 360 }).stampOpaqueOccluders(eye, [
      { ...wall, min: point(x, 0, -7), max: point(x + 2, 9, -0.3) },
      { ...wall, min: point(x, 0, 0.3), max: point(x + 2, 9, 7) },
    ])
    for (const z of [-5, 5]) {
      const corner = point(sign * 20, 3, z)
      expect(h.isBoxOccludedByHorizon(corner, corner, eye)).toBe(true)
    }
    expect(h.isBoxOccludedByHorizon(point(sign * 20, 2, -5), point(sign * 20, 4, 5), eye)).toBe(
      false,
    )
  }
})

test('the closest point of a wide top face can be visible even when its corners are hidden', () => {
  const h = buildTerrainHorizon(
    eye,
    {
      minimumHeight: (x, z, r) => (Math.abs(Math.hypot(x, z) - 5) + r < 1 ? 6 : 0),
    },
    options,
  )
  const min = point(20, 2, -15)
  const max = point(22, 16, 15)
  for (const z of [-15, 15]) {
    const corner = point(20, 16, z)
    expect(h.isBoxOccludedByHorizon(corner, corner, eye)).toBe(true)
  }
  expect(h.isBoxOccludedByHorizon(min, max, eye)).toBe(false)
})

test('incomplete, open and stale information fails open, including mutated cameras', () => {
  const cam = { ...eye }
  const h = new HorizonCuller(options)
  const hidden = () => h.isBoxOccludedByHorizon(point(20, 0, 0), point(21, 6, 1), cam)
  expect(hidden()).toBe(false)
  h.stampOpaqueOccluders(cam, [wall])
  expect(hidden()).toBe(true)
  cam.z = 0.00001
  expect(hidden()).toBe(false)
  for (const flags of [
    { open: true },
    { transparent: true },
    { solid: false },
    { opaque: false },
  ]) {
    h.stampOpaqueOccluders(cam, [{ ...wall, ...flags }])
    expect(hidden()).toBe(false)
  }
  h.stampOpaqueOccluders(cam, [])
  expect(hidden()).toBe(false)
  expect(() => new HorizonCuller({ bins: 0 })).toThrow()
})

test('a narrow terrain notch between sampled rays vetoes a cull', () => {
  const min = point(110, 2, -0.01)
  const max = point(111, 4, 0.01)
  const height = (_x: number, z: number) => Math.min(20, 1000 * Math.abs(z))
  const h = buildTerrainHorizon(eye, height, options)
  expect(h.isBoxOccludedByHorizon(min, max, eye)).toBe(false)
  h.buildTerrainHorizon(eye, {
    minimumHeight: (x, z, r) => height(x, Math.max(Math.abs(z) - r, 0)),
  })
  expect(h.isBoxOccludedByHorizon(min, max, eye)).toBe(false)
  h.buildTerrainHorizon(eye, { minimumHeight: (x, _z, r) => (x - r > 38 && x + r < 55 ? 14 : 0) })
  expect(h.isBoxOccludedByHorizon(min, max, eye)).toBe(true)
  expect(h.isBoxOccludedByHorizon(point(35, 0, 0), point(37, 3, 1), eye)).toBe(false)
  h.stampOpaqueOccluders(point(1, 3, 0), [])
  expect(h.isBoxOccludedByHorizon(min, max, point(1, 3, 0))).toBe(false)
})

// Independent segment/slab oracle, only in tests. No angular bins, slope
// comparisons or ring quantization are shared with the culler.
function intersects(from: typeof eye, to: typeof eye, box: HorizonOccluder) {
  let enter = 0
  let exit = 1
  for (const k of ['x', 'y', 'z'] as const) {
    const delta = to[k] - from[k]
    if (delta === 0) {
      if (from[k] < box.min[k] || from[k] > box.max[k]) return false
      continue
    }
    const a = (box.min[k] - from[k]) / delta
    const b = (box.max[k] - from[k]) / delta
    enter = Math.max(enter, Math.min(a, b))
    exit = Math.min(exit, Math.max(a, b))
  }
  return enter < exit
}

test('randomized solids and graded ridges hide every sampled point of each rejected AABB', () => {
  let seed = 0x516a
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  let rejected = 0
  let urban = 0
  for (let scene = 0; scene < 36; scene++) {
    const cam = point(rand() * 30, rand() * 25 - 4, rand() * 30)
    const boxes = Array.from({ length: 24 }, () => {
      const x = cam.x + rand() * 120 - 60
      const z = cam.z + rand() * 120 - 60
      const y = rand() * 16 - 8
      return {
        min: point(x, y, z),
        max: point(x + rand() * 14 + 2, y + rand() * 30 + 4, z + rand() * 14 + 2),
        opaque: true,
        solid: true,
        transparent: rand() < 0.2,
      }
    })
    const h = new HorizonCuller({ ...options, bins: 93 + scene, maxGradient: 1 })
    const ridge = (r: number) => 16 - Math.abs(r - 45)
    if (scene % 2) h.buildTerrainHorizon(cam, (x, z) => ridge(Math.hypot(x - cam.x, z - cam.z)))
    h.stampOpaqueOccluders(cam, boxes)
    for (let target = 0; target < 220; target++) {
      const a = rand() * Math.PI * 2
      const r = rand() * 220 + 1
      const min = point(cam.x + r * Math.cos(a), rand() * 36 - 12, cam.z + r * Math.sin(a))
      const max = point(min.x + rand() * 8, min.y + rand() * 15, min.z + rand() * 8)
      if (!h.isBoxOccludedByHorizon(min, max, cam)) continue
      rejected++
      if (scene % 2 === 0) urban++
      const coords = (lo: number, hi: number) => [lo, (lo + hi) / 2, hi]
      for (const x of coords(min.x, max.x))
        for (const z of coords(min.z, max.z)) {
          const distance = Math.hypot(x - cam.x, z - cam.z)
          for (const y of coords(min.y, max.y)) {
            // The terrain is piecewise linear along any radial line. A blocked
            // point must be below the ridge peak or below the endpoint surface.
            if (
              scene % 2 &&
              (y <= ridge(distance) ||
                (distance >= 45 && cam.y + ((y - cam.y) * 45) / distance <= 16))
            )
              continue
            expect(boxes.some((b) => !b.transparent && intersects(cam, point(x, y, z), b))).toBe(
              true,
            )
          }
        }
    }
  }
  expect(urban).toBeGreaterThan(50)
  expect(rejected).toBeGreaterThan(400)
})

test('a rotated vertical face stamps only its actual angular interval and fails open at a break', () => {
  const h = new HorizonCuller(options)
  const a = point(9, 0, -5),
    b = point(14, 0, 5)
  const hidden = (z: number) => h.isBoxOccludedByHorizon(point(35, 2, z), point(36, 4, z + 1), eye)
  h.stampOpaqueOccluders(eye, [], [{ a, b, top: 10 }])
  expect(hidden(0)).toBe(true)
  expect(hidden(14)).toBe(false)
  h.stampOpaqueOccluders(
    eye,
    [],
    [
      { a, b: point(11, 0, -1), top: 10 },
      { a: point(12, 0, 1), b, top: 10 },
    ],
  )
  expect(hidden(0)).toBe(false)
  h.stampOpaqueOccluders(eye, [], [{ a, b: point(14, 1, 5), top: 10 }])
  expect(hidden(0)).toBe(false)
})

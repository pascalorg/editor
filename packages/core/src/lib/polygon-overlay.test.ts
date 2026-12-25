import { describe, expect, test } from 'bun:test'
import endless from './__fixtures__/endless-outlines.json'
import {
  area,
  difference,
  intersection,
  type MultiPolygon,
  type Ring,
  union,
} from './polygon-boolean'
import {
  OverlayLimitError,
  type OverlayOperand,
  type OverlayOperation,
  overlay,
} from './polygon-overlay'

/** Start and number of the random shapes: a run over many seeds sets both. */
const FROM = Number(process.env.FROM ?? 1)
const SHAPES = Number(process.env.SHAPES ?? 1500)
const GRID = 1e-4

type Shape = { outer: Ring; holes: Ring[] }
const shapesOf = (operand: OverlayOperand): Shape[] =>
  operand.map(([outer, ...holes]) => ({ outer: outer as Ring, holes: holes as Ring[] }))

/** Told from the drawn rings alone, not from anything the engine works out. */
function winding(ring: Ring, [x, z]: [number, number]): number {
  let count = 0
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i]!
    const [bx, bz] = ring[(i + 1) % ring.length]!
    if (az > z === bz > z) continue
    const left = (bx - ax) * (z - az) - (bz - az) * (x - ax) > 0
    if (left === bz > az) count += bz > az ? 1 : -1
  }
  return count
}
const within = (shapes: readonly Shape[], p: [number, number]) =>
  shapes.some(
    ({ outer, holes }) => winding(outer, p) !== 0 && !holes.some((hole) => winding(hole, p) !== 0),
  )
function distance(shapes: readonly Shape[], [x, z]: [number, number]): number {
  let nearest = Number.POSITIVE_INFINITY
  for (const { outer, holes } of shapes)
    for (const ring of [outer, ...holes])
      for (let i = 0; i < ring.length; i++) {
        const [ax, az] = ring[i]!
        const [bx, bz] = ring[(i + 1) % ring.length]!
        const [dx, dz] = [bx - ax, bz - az]
        const size = dx * dx + dz * dz
        const t = size ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / size)) : 0
        nearest = Math.min(nearest, Math.hypot(x - ax - t * dx, z - az - t * dz))
      }
  return nearest
}
const length = (shapes: readonly Shape[]) =>
  shapes
    .flatMap(({ outer, holes }) => [outer, ...holes])
    .flatMap((ring) => ring.map((p, i) => [p, ring[(i + 1) % ring.length]!] as const))
    .reduce((sum, [a, b]) => sum + Math.hypot(b[0] - a[0], b[1] - a[1]), 0)

function seeded(seed: number) {
  let state = (seed * 2654435761) >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), state | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Two shapes as bad as drawings, copies and offsets make them. */
function badShapes(seed: number): [Shape[], Shape[]] {
  const random = seeded(seed)
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!
  const between = (from: number, to: number) => from + random() * (to - from)
  const round = (value: number) => Math.round(value / GRID) * GRID
  // From a few grid units across to a site, sometimes far from the origin.
  const size = pick([0.002, 0.01, 0.3, 5, 5, 5, 40, 400])
  const [ox, oz] = pick([
    [0, 0],
    [0, 0],
    [-size / 2, -size / 2],
    [41_250.5, -98_000.25],
  ] as const)
  const point = (): [number, number] => [ox + between(0, size), oz + between(0, size)]
  const around = (): Ring => {
    const [cx, cz] = point()
    const count = 3 + Math.floor(random() * 9)
    const radius = size * between(0.1, 0.6)
    return Array.from({ length: count }, (_, i) => {
      const angle = (i / count) * Math.PI * 2
      const r = radius * between(0.4, 1)
      return [cx + Math.cos(angle) * r, cz + Math.sin(angle) * r]
    })
  }
  const box = (): Ring => {
    const [x, z] = point()
    const [w, d] = [size * between(0.05, 0.8), size * between(0.05, 0.8)]
    const turn = pick([0, 0, 0, Math.PI / 4, random()])
    const [cos, sin] = [Math.cos(turn), Math.sin(turn)]
    return [
      [0, 0],
      [w, 0],
      [w, d],
      [0, d],
    ].map(([a, b]): [number, number] => [x + a! * cos - b! * sin, z + a! * sin + b! * cos])
  }
  /** A curved wall: two arcs a thickness apart. */
  const arc = (): Ring => {
    const [cx, cz] = point()
    const [radius, thick] = [size * between(0.2, 0.8), size * between(0.005, 0.1)]
    const [start, sweep] = [random() * 6, between(0.3, 3)]
    const steps = 6 + Math.floor(random() * 24)
    const along = (r: number) =>
      Array.from({ length: steps + 1 }, (_, i): [number, number] => {
        const angle = start + (sweep * i) / steps
        return [cx + Math.cos(angle) * r, cz + Math.sin(angle) * r]
      })
    return [...along(radius), ...along(radius - thick).reverse()]
  }
  const scribble = (): Ring => Array.from({ length: 4 + Math.floor(random() * 8) }, point)
  const nudge = (value: number) => value + Math.round(between(-3, 3)) * GRID
  const spoil = (ring: Ring): Ring => {
    let result = ring.map(([x, z]): [number, number] => [x, z])
    for (let i = 0; i < 4; i++) {
      const at = Math.floor(random() * result.length)
      const [a, b] = [result[at]!, result[(at + 1) % result.length]!]
      const t = random()
      const on: [number, number] = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
      switch (pick(['none', 'repeat', 'near', 'on', 'spike', 'back', 'shift'] as const)) {
        case 'repeat':
          result.splice(at, 0, [a[0], a[1]], [a[0], a[1]])
          break
        case 'near':
          result.splice(at, 0, [nudge(a[0]), nudge(a[1])], [nudge(a[0]), nudge(a[1])])
          break
        case 'on':
          result.splice(at + 1, 0, [on[0], on[1]], [nudge(on[0]), nudge(on[1])])
          break
        case 'spike':
          result.splice(at + 1, 0, on, point(), [on[0], on[1]])
          break
        case 'back':
          result.splice(at + 1, 0, [b[0], b[1]], on)
          break
        case 'shift':
          result = [...result, ...result.map(([x, z]): [number, number] => [nudge(x), nudge(z)])]
      }
      if (result.length > 160) break
    }
    return result
  }
  const ring = () => {
    const drawn = pick([around, box, box, arc, arc, scribble])()
    return random() < 0.6 ? spoil(drawn) : drawn
  }
  const one = Array.from(
    { length: 1 + Math.floor(random() * 3) },
    (): Shape => ({ outer: ring(), holes: random() < 0.3 ? [ring()] : [] }),
  )
  // The other shape is often the same outline once more, a hair beside it.
  const other = Array.from({ length: 1 + Math.floor(random() * 3) }, (): Shape => {
    if (random() < 0.5) return { outer: ring(), holes: random() < 0.3 ? [ring()] : [] }
    const same = pick(one)
    const move = pick([0, 0, GRID, 2 * GRID])
    return {
      outer: same.outer.map(([x, z]) => [
        x + move + (random() < 0.1 ? GRID : 0),
        z - move * pick([0, 1]),
      ]),
      holes: random() < 0.3 ? [ring()] : [],
    }
  })
  const drawn = (shapes: Shape[]) =>
    shapes.map(({ outer, holes }) => ({
      outer: outer.map(([x, z]): [number, number] => [round(x), round(z)]),
      holes: holes.map((hole) => hole.map(([x, z]): [number, number] => [round(x), round(z)])),
    }))
  return [drawn(one), drawn(other)]
}

/** What is wrong with a result, by points and by area. */
function wrong(a: Shape[], b: Shape[], random: () => number): string[] {
  const results = {
    union: union([a, b]),
    difference: difference(a, b),
    intersection: intersection(a, b),
  }
  const found: string[] = []
  const all = [...a, ...b].flatMap(({ outer }) => outer)
  const [xs, zs] = [all.map(([x]) => x), all.map(([, z]) => z)]
  const [west, east, south, north] = [
    Math.min(...xs),
    Math.max(...xs),
    Math.min(...zs),
    Math.max(...zs),
  ]
  for (let i = 0; i < 40; i++) {
    const near = i % 2 ? all[Math.floor(random() * all.length)]! : null
    const p: [number, number] = near
      ? [near[0] + (random() - 0.5) * 0.004, near[1] + (random() - 0.5) * 0.004]
      : [west + random() * (east - west), south + random() * (north - south)]
    // An outline may move to the grid and to a crossing beside it. These are made to need that
    // several times over in one place.
    if (distance([...a, ...b], p) < 4 * GRID) continue
    const [inA, inB] = [within(a, p), within(b, p)]
    const expected = { union: inA || inB, difference: inA && !inB, intersection: inA && inB }
    for (const operation of ['union', 'difference', 'intersection'] as const) {
      const result = results[operation]
      if (within(result, p) === expected[operation]) continue
      // Under a square millimetre a piece is left out.
      if (area([...a]) < 1e-4) continue
      found.push(`${operation} at ${p}: ${!expected[operation]}`)
    }
  }
  const slack = 2 * GRID * (length(a) + length(b)) + 1e-5
  const own = area(union([a]))
  const sums = {
    'what is cut and what is left': own - area(results.difference) - area(results.intersection),
    'one and the rest of the other': area(results.union) - own - area(difference(b, a)),
  }
  for (const [name, off] of Object.entries(sums))
    if (Math.abs(off) > slack) found.push(`${name}: ${off.toFixed(5)} m²`)
  return found
}

describe('outlines that never came back from the clipper', () => {
  for (const [name, { operation, operands }] of Object.entries(endless))
    test(name, () => {
      const [a, b] = (operands as unknown as OverlayOperand[]).map(shapesOf) as [Shape[], Shape[]]
      expect(wrong(a, b, seeded(1))).toEqual([])
      const start = performance.now()
      const result = overlay(
        operation as OverlayOperation,
        operands as unknown as OverlayOperand[],
        1e4,
      )
      expect(performance.now() - start).toBeLessThan(200)
      expect(result.length).toBeGreaterThan(0)
    })
})

test('bad outlines give the area they draw, and always end', () => {
  let slowest = 0
  for (let seed = FROM; seed < FROM + SHAPES; seed++) {
    const [a, b] = badShapes(seed)
    const start = performance.now()
    const found = wrong(a, b, seeded(seed + 1))
    slowest = Math.max(slowest, performance.now() - start)
    expect({ seed, found }).toEqual({ seed, found: [] })
  }
  if (process.env.SHAPES) console.log(`slowest ${slowest.toFixed(1)} ms`)
  expect(slowest).toBeLessThan(5000)
}, 3_600_000)

test('a second pass finds nothing more to do', () => {
  let changed = 0
  for (let seed = FROM; seed < FROM + 300; seed++) {
    const [a, b] = badShapes(seed)
    const once: MultiPolygon = union([a, b])
    const off = Math.abs(area(union([once])) - area(once))
    if (off > 2 * GRID * length(once) + 1e-6) changed++
  }
  expect(changed).toBe(0)
})

test('work has an end that is told', () => {
  const [a, b] = badShapes(5)
  const operand = (shapes: Shape[]) => shapes.map(({ outer, holes }) => [outer, ...holes])
  expect(() => overlay('union', [operand(a), operand(b)], 1e4, 2)).toThrow(OverlayLimitError)
})

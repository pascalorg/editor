import { describe, expect, test } from 'bun:test'
import { LevelNode, StairNode } from '../schema'
import { stairClearanceOpening } from '../systems/stair/stair-clearance'
import { openingShape } from './opening-outline'
import {
  cornerWithItsCurves,
  moveOutlineCorners,
  outlineSides,
  outlineSidesInHand,
  sideMiddle,
} from './outline-sides'
import { union } from './polygon-boolean'

type Ring = [number, number][]
const arc = (cx: number, cz: number, r: number, from: number, to: number, steps: number): Ring =>
  Array.from({ length: steps + 1 }, (_, i) => {
    const angle = from + ((to - from) * i) / steps
    return [cx + r * Math.cos(angle), cz + r * Math.sin(angle)]
  })
const circle = (r: number, steps: number, cx = 0, cz = 0) =>
  arc(cx, cz, r, 0, Math.PI * 2, steps).slice(0, -1)

const stairCut = (data: object): Ring => {
  const stair = StairNode.parse({
    id: 'stair_a',
    parentId: 'level_a',
    fromLevelId: 'level_a',
    toLevelId: 'level_b',
    ...data,
  })
  const nodes = {
    level_a: LevelNode.parse({ id: 'level_a', level: 0 }),
    level_b: LevelNode.parse({ id: 'level_b', level: 1 }),
    stair_a: stair,
  }
  const [cut] = stairClearanceOpening(stair, nodes as never, 2.3, 0.1, 2.5)!
  return openingShape(cut as Ring)
}
const curved = stairCut({ stairType: 'curved', sweepAngle: 1.57, width: 1.4, innerRadius: 3 })
const spiral = stairCut({ stairType: 'spiral', sweepAngle: 6.2, width: 1, innerRadius: 0.05 })
const blob = union([circle(1, 24), circle(1, 24, 1.2, 0.3), circle(1, 24, 2.1, 1.3)])[0]!.outer

const shapes: Record<string, Ring> = { curved, spiral, circle: circle(1.5, 32), blob }

describe('what a person sees as corners and sides', () => {
  test('a straight outline: every point, with a corner put in by hand a little off its side', () => {
    const plan: Ring = [
      [0, 0],
      [2, 0.05],
      [4, 0],
      [4, 1],
      [6, 1],
      [6, 4],
      [0, 4],
    ]
    const { corners, sides } = outlineSides(plan)
    expect(corners).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(sides.every(({ between }) => !between.length)).toBe(true)
  })

  test('a chamfer of 30 mm and a notch of 40 mm keep all their corners', () => {
    const plan: Ring = [
      [0, 0],
      [1.97, 0],
      [2, 0.03],
      [2, 3],
      [1, 3],
      [1, 2.96],
      [0.96, 2.96],
      [0.96, 3],
      [0, 3],
    ]
    expect(outlineSides(plan).corners).toHaveLength(9)
  })

  test('a curved stair: its four corners, and two of its sides curves', () => {
    expect(curved.length).toBeGreaterThan(50)
    const { corners, sides } = outlineSides(curved)
    expect(corners).toHaveLength(4)
    expect(sides.map((side) => side.curved).sort()).toEqual([false, false, true, true])
  })

  test('millimetre steps left by the cut make no corners, whatever the stair', () => {
    for (const stairType of ['curved', 'spiral'])
      for (const sweepAngle of [0.4, 0.8, 1.57, 2.6, 3.14, 4.7, 6.2])
        for (const [width, innerRadius] of [
          [1, 0.05],
          [1, 0.9],
          [1.4, 3],
        ])
          expect(
            outlineSides(stairCut({ stairType, sweepAngle, width, innerRadius })).corners.length,
          ).toBeLessThanOrEqual(8)
  })

  test('an outline without corners gets four to eight, evenly spread', () => {
    const { corners, sides } = outlineSides(circle(1.5, 32))
    expect(corners).toEqual([0, 8, 16, 24])
    expect(sides.every((side) => side.curved)).toBe(true)
    const wavy: Ring = Array.from({ length: 90 }, (_, i) => {
      const angle = (i / 90) * Math.PI * 2
      const r = 2 + 0.25 * Math.sin(angle * 5)
      return [r * Math.cos(angle), r * Math.sin(angle)]
    })
    const spread = outlineSides(wavy).corners.length
    expect(spread).toBeGreaterThan(4)
    expect(spread).toBeLessThanOrEqual(8)
    const patch = outlineSides(blob).corners.length
    expect(patch).toBeGreaterThanOrEqual(3)
    expect(patch).toBeLessThanOrEqual(8)
  })

  test('the arrow of a curve stands on it, in its middle', () => {
    const ring = circle(1.5, 32)
    const { point } = sideMiddle(ring, outlineSides(ring).sides[0]!)
    expect(point[0]).toBeCloseTo(1.5 * Math.SQRT1_2)
    expect(point[1]).toBeCloseTo(1.5 * Math.SQRT1_2)
  })
})

describe('a corner put elsewhere', () => {
  test('takes its curve along as the same curve, and leaves the others as they were', () => {
    const sides = outlineSides(curved)
    const run = sides.sides.find((side) => side.curved)!
    const [x, z] = curved[run.to]!
    const next = moveOutlineCorners(curved, sides, new Map([[run.to, [x + 0.4, z - 0.3]]]))
    const shape = (ring: Ring) => {
      const [a, b] = [ring[run.from]!, ring[run.to]!]
      const chord = Math.hypot(b[0] - a[0], b[1] - a[1])
      return run.between.map((i) =>
        [a, b].map((p) => Math.hypot(p[0] - ring[i]![0], p[1] - ring[i]![1]) / chord),
      )
    }
    for (const [i, [a, b]] of shape(next).entries()) {
      expect(a).toBeCloseTo(shape(curved)[i]![0]!)
      expect(b).toBeCloseTo(shape(curved)[i]![1]!)
    }
    for (const side of sides.sides)
      if (side.from !== run.to && side.to !== run.to)
        for (const i of [side.from, ...side.between]) expect(next[i]).toEqual(curved[i]!)
  })

  // A fixed sequence, so that a failure can be read again.
  let seed = 7
  const random = () => {
    seed = (seed * 16_807) % 2_147_483_647
    return seed / 2_147_483_647
  }
  for (const [name, ring] of Object.entries(shapes))
    test(`${name}: there and back is the same outline within a millimetre`, () => {
      const sides = outlineSides(ring)
      for (let k = 0; k < 200; k++) {
        const corner = sides.corners[Math.floor(random() * sides.corners.length)]!
        const [x, z] = ring[corner]!
        const to: [number, number] = [x + random() * 2 - 1, z + random() * 2 - 1]
        // A curve pressed onto a tenth of its size cannot be stored to a tenth of a millimetre.
        const pressed = sides.sides.some(({ from, to: end, curved: is }) => {
          if (!is || (from !== corner && end !== corner)) return false
          const [ox, oz] = ring[from === corner ? end : from]!
          return Math.hypot(to[0] - ox, to[1] - oz) < Math.hypot(x - ox, z - oz) / 5
        })
        if (pressed) continue
        const there = moveOutlineCorners(
          ring,
          sides,
          new Map([[corner, to]]),
          // As a release stores it.
        ).map(([a, b]): [number, number] => [Math.round(a * 1e4) / 1e4, Math.round(b * 1e4) / 1e4])
        const back = moveOutlineCorners(
          there,
          // The next gesture: only the corners are remembered.
          outlineSides(there, sides.corners),
          new Map([[corner, [x, z]]]),
        )
        for (const [i, point] of back.entries())
          expect(Math.hypot(point[0] - ring[i]![0], point[1] - ring[i]![1])).toBeLessThan(1e-3)
      }
    })

  test('in hand the corners stay the ones it had, and a point it gains is one', () => {
    const ring = circle(1.5, 32)
    const pulled = ring.map((p, i): [number, number] => (i === 8 ? [0, 4] : p))
    expect(outlineSidesInHand(pulled, ring).corners).toEqual([0, 8, 16, 24])
    const { sides } = outlineSides(curved)
    const straight = sides.find((side) => !side.curved)!
    const gained = [...curved]
    gained.splice(straight.from + 1, 0, sideMiddle(curved, straight).point)
    expect(outlineSidesInHand(gained, curved).corners).toContain(straight.from + 1)
    expect(outlineSidesInHand(gained, curved).corners).toHaveLength(5)
  })

  test('taken away it takes the curves it ends, and a straight side is left', () => {
    const ring = circle(1.5, 32)
    const gone = cornerWithItsCurves(8, outlineSides(ring))
    expect(ring.filter((_, i) => !gone.includes(i))).toHaveLength(32 - 15)
  })
})

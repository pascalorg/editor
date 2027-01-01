import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { bathroom, eye, lightBathroom, roomLight } from './__tests__/bathroom'
import { screen } from './__tests__/screen-scene'
import { type Solid, sdfField } from './__tests__/sdf-field'
import { compileWgsl } from './__tests__/wgsl-cpu'
import { LOOKING_UP_WGSL } from './dim-room'
import { daylightUniforms } from './runtime'
import { traceWgsl } from './ultra-sdf-trace'

type Vec = readonly number[]
const luminance = ([r, g, b]: Vec) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!

/** Pixels of the photograph of the day, and what they show. */
const view = screen(bathroom, eye('day'), [1600, 900])
const pixel = (name: string, x: number, y: number) => {
  const { p, n, name: shown } = view.at(x, y)!
  expect(shown).toBe(name)
  return { p, n }
}
/** Across the inside of the bath, on the side of the window: the part the camera sees. */
const inside = () =>
  [
    [830, 670],
    [890, 660],
    [890, 690],
    [950, 710],
    [1010, 700],
  ].map(([x, y]) => pixel('bath', x!, y!))
const front = () => pixel('bath', 950, 810)
const floor = () => pixel('floor', 600, 860)

const PORCELAIN = 0.9
const MICROCEMENT = 0.12

let light: Record<'before' | 'now', (p: Vec, n: Vec) => number>
let restore: () => void
beforeAll(() => {
  const lit = lightBathroom()
  restore = lit.restore
  // A summer noon opens the room up in full: without that this would test nothing.
  expect(lit.stops).toBeCloseTo(0.6, 3)
  const [before, now] = [roomLight(false), roomLight(true)]
  light = { before: (p, n) => luminance(before(p, n)), now: (p, n) => luminance(now(p, n)) }
})

afterAll(() => restore())

describe('by day the light of the room', () => {
  test('reaches down into a white bath under the window, and stays off the dark floor', () => {
    for (const { p, n } of inside()) {
      expect(light.now(p, n) / light.before(p, n)).toBeGreaterThan(4)
      // As bright as a wall at eye level, not brighter.
      expect(light.now(p, n)).toBeWithin(0.45, 0.9)
    }
    for (const { p, n } of [floor(), front()]) expect(light.now(p, n)).toBe(light.before(p, n))
    const lit = inside().map(({ p, n }) => light.now(p, n) * PORCELAIN)
    const dark = light.now(floor().p, floor().n) * MICROCEMENT
    expect(Math.min(...lit) / dark).toBeGreaterThan(3)
  })

  test('is on all that looks up from 30 cm, and on no front or underside', () => {
    const up = [0, 1, 0]
    for (const y of [0.45, 0.75, 0.87]) {
      const gain = light.now([1.6, y, 2.4], up) / light.before([1.6, y, 2.4], up)
      expect(gain).toBeWithin(1.5, 2)
    }
    for (const n of [
      [0, 0, 1],
      [0, -1, 0],
      [0, -0.3, 0.954],
    ])
      expect(light.now([1.6, 0.45, 2.4], n)).toBe(light.before([1.6, 0.45, 2.4], n))
  })

  test('has no fill in a room that is not opened up, as at night', () => {
    const fill = daylightUniforms.ultraRoomFill.value
    const kept = fill.clone()
    fill.set(0, 0, 0, 0)
    for (const { p, n } of [...inside(), floor(), front()])
      expect(light.now(p, n)).toBe(light.before(p, n))
    fill.copy(kept)
  })
})

/** What the distance field takes: the share of the four cones that solids cover. */
const source = traceWgsl(false)
const start = source.indexOf('fn dualCone(')
const { dualCone } = compileWgsl(source.slice(start, source.indexOf('\n}', start) + 2))
const { lookingUp } = compileWgsl(LOOKING_UP_WGSL)
type Point = { p: Vec; n: Vec }
const BATH: Solid = { min: [0.735, 0, 0.11], max: [2.425, 0.59, 0.95] }
const TABLE: Solid = { min: [1.2, 0, 1.9], max: [2, 0.74, 2.7] }
const CHAIR: Solid = { min: [1.35, 0, 2.2], max: [1.8, 0.9, 2.65] }
const SHELL: Solid[] = [
  { min: [-0.16, -0.2, -0.16], max: [3.33, 0, 3.64], structural: true },
  { min: [-0.16, 0, -0.16], max: [3.33, 1.032, 0], structural: true },
]
/** The voxels lie elsewhere for each place of the camera. */
const CENTRES = [
  [1.5, 1.25, 1.5],
  [1.56, 1.31, 1.44],
  [1.75, 1.5, 1.75],
]
const bake = (solids: Solid[]) =>
  CENTRES.map((centre) => ({ centre, ...sdfField([...SHELL, ...solids], centre) }))

function covered(fields: ReturnType<typeof bake>, { p, n }: Point, opened: number) {
  const loose = opened * (lookingUp!(p[1]!, n[1]!) as number)
  // The cones of the trace, for a normal that has no part along x.
  const axes = [0, 1, 2].map((k) => {
    const [c, s] = [Math.cos((k * 2 * Math.PI) / 3), Math.sin((k * 2 * Math.PI) / 3)]
    const across = [0.82849 * c, -0.82849 * s * n[2]!, 0.82849 * s * n[1]!]
    return n.map((v, i) => 0.56 * v + across[i]!)
  })
  const shares = fields.map(({ centre, near, far }) => {
    const at = p.map((v, i) => v - centre[i]!)
    const cone = (axis: Vec) =>
      (dualCone!(at, at, n, axis, 0.32, false, loose, near, far, far, {}) as Vec)[3]!
    return [n, ...axes].reduce((sum, axis) => sum + cone(axis), 0) / 4
  })
  return { least: Math.min(...shares), most: Math.max(...shares) }
}

describe('the solid box a bath is in the distance field', () => {
  const bath = bake([BATH])
  const low: Point = { p: [1.58, 0.3, 0.2], n: [0, 0.44, 0.9] }
  const high: Point = { p: [1.58, 0.45, 0.16], n: [0, 0.17, 0.985] }
  const up = [0, 1, 0]

  test('does not shade by day the walls inside it', () => {
    for (const point of [low, high]) {
      expect(covered(bath, point, 0).least).toBeGreaterThan(0.9)
      expect(covered(bath, point, 1).most).toBeLessThan(0.3)
    }
  })

  test('shades as before the floor under a table, a floor beside the bath, and its front', () => {
    const table = bake([TABLE])
    const under: Point = { p: [1.6, 0, 2.3], n: up }
    for (const [fields, point] of [
      [table, under],
      [table, { p: [1.6, 0.74, 2.3], n: up }],
      [bath, { p: [1.6, 0, 1], n: up }],
      [bath, { p: [1.6, 0.3, 0.95], n: [0, 0, 1] }],
    ] as [typeof bath, Point][])
      expect(covered(fields, point, 1)).toEqual(covered(fields, point, 0))
    expect(covered(table, under, 1).least).toBeGreaterThan(0.9)
  })

  // A cone goes on by 25 cm at least: it misses the gap under a cabinet any closer.
  test('is let go only until the cone has left it: a cabinet 60 cm above still shades', () => {
    const cabinet: Solid = { min: [0.7, 1.2, 0], max: [2.5, 1.9, 1] }
    const below = covered(bake([BATH, cabinet]), low, 1)
    expect(below.least).toBeGreaterThan(covered(bath, low, 1).most + 0.1)
  })

  // The field cannot tell a seat in the box of its chair, or of a table, from a wall in a bath.
  test('lets go of a seat too, even one under a table', () => {
    const seat: Point = { p: [1.6, 0.45, 2.4], n: up }
    for (const solids of [[CHAIR], [CHAIR, TABLE]])
      expect(covered(bake(solids), seat, 1).most).toBeLessThan(0.3)
  })
})

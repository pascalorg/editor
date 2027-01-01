import { describe, expect, test } from 'bun:test'
import { Color } from 'three'
import { float, int, vec3 } from 'three/tsl'
import { cpuNode } from './__tests__/node-cpu'
import {
  HIT_CEILING,
  HIT_FLOOR,
  HIT_WALL_X,
  HIT_WALL_Z,
  roomExitNode,
  roomFaceNode,
  roomFinishNode,
  roomInteriorNode,
} from './interior-parallax'
import { lampBounce, luminance } from './lamp-flux'
import { LAMP_BOUNCED, tintBounced } from './room-bounce'

/** A room 7.2 m wide, 3 m high and 6 m deep behind a facade in the plane z = 0 that faces +z. */
const LOW = [-3.6, 36, -6]
const SIZE = [7.2, 3, 6]
const box = { low: 'vec3', size: 'vec3' } as const

const exit = cpuNode(
  { origin: 'vec3', ray: 'vec3', ...box },
  ({ origin, ray, low, size }) => roomExitNode(origin, ray, low, size).xyz,
)
const face = cpuNode({ origin: 'vec3', ray: 'vec3', ...box }, ({ origin, ray, low, size }) =>
  vec3(roomFaceNode(roomExitNode(origin, ray, low, size).xyz, ray, size)),
)
const interior = cpuNode(
  {
    origin: 'vec3',
    ray: 'vec3',
    ...box,
    facing: 'float',
    texel: 'float',
    hue: 'vec3',
    seed: 'float',
    lamp: 'vec3',
    day: 'vec3',
  },
  (view) => roomInteriorNode({ ...view, room: int(-1) }),
)

const unit = (v: number[]) => v.map((x) => x / Math.hypot(...v))
/** From an eye 45 m out, `degrees` to the right of the facade's normal and `up` metres above. */
function look(degrees: number, up = 0, at = [0, 37.5, 0]) {
  const a = (degrees * Math.PI) / 180
  return { origin: at, ray: unit([-45 * Math.sin(a), -up, -45 * Math.cos(a)]) }
}
const hitOf = (view: ReturnType<typeof look>, room = { low: LOW, size: SIZE }) => ({
  at: exit({ ...view, ...room }),
  face: face({ ...view, ...room })[0],
})
const OFF = [0, 0, 0]
/** A room that drew boards and not stone. */
const OAK_FLOOR = 7
const shade = (
  view: ReturnType<typeof look>,
  light: { lamp?: number[]; day?: number[]; texel?: number; seed?: number; hue?: number[] },
) =>
  interior({
    ...view,
    low: LOW,
    size: SIZE,
    facing: -view.ray[2]!,
    texel: light.texel ?? 0.04,
    hue: light.hue ?? [1, 1, 1],
    seed: light.seed ?? 5,
    lamp: light.lamp ?? OFF,
    day: light.day ?? OFF,
  })
const luma = ([r, g, b]: number[]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!

describe('the ray from a pane into its room', () => {
  test('meets the ceiling from below, the floor from above and the back wall when level', () => {
    const below = hitOf(look(0, -30))
    expect(below.face).toBe(HIT_CEILING)
    expect(below.at[1]).toBeCloseTo(3, 5)
    const above = hitOf(look(0, 30))
    expect(above.face).toBe(HIT_FLOOR)
    expect(above.at[1]).toBeCloseTo(0, 5)
    const level = hitOf(look(0))
    expect(level.face).toBe(HIT_WALL_Z)
    // The middle of the back wall: 3.6 m along it, 1.5 m up.
    expect(level.at[0]).toBeCloseTo(3.6, 5)
    expect(level.at[1]).toBeCloseTo(1.5, 5)
    expect(level.at[2]).toBeCloseTo(0, 1)
  })

  test('slides along the back wall as the eye moves, by the depth of the room', () => {
    let last = Number.POSITIVE_INFINITY
    for (let degrees = -28; degrees <= 28; degrees += 4) {
      const { at, face } = hitOf(look(degrees))
      expect(face).toBe(HIT_WALL_Z)
      expect(at[0]!).toBeLessThan(last)
      expect(at[0]!).toBeCloseTo(3.6 - 6 * Math.tan((degrees * Math.PI) / 180), 1)
      last = at[0]!
    }
  })

  test('reaches the wall opposite the eye once it stands far enough to one side', () => {
    const [fromLeft, fromRight] = [hitOf(look(-50)), hitOf(look(50))]
    expect([fromLeft.face, fromRight.face]).toEqual([HIT_WALL_X, HIT_WALL_X])
    expect(fromLeft.at[0]).toBeCloseTo(7.2, 5)
    expect(fromRight.at[0]).toBeCloseTo(0, 5)
    // As deep into the room on either side: 3.6 m away at 50 degrees.
    expect(fromLeft.at[2]).toBeCloseTo(6 - 3.6 / Math.tan((50 * Math.PI) / 180), 1)
    expect(fromRight.at[2]).toBeCloseTo(fromLeft.at[2]!, 5)
  })

  test('sees one still room across a mullion, and across a facade that turns', () => {
    // 5 mm either side of a mullion the picture has moved on by no more than that.
    const [a, b] = [-0.005, 0.005].map((x) => hitOf(look(20, 4, [x, 37.8, 0])).at)
    for (const i of [0, 1, 2]) expect(Math.abs(a![i]! - b![i]!)).toBeLessThan(0.011)
    // The hit depends on where the pane is, never on which way it faces.
    const [z, x] = [hitOf(look(0)), hitOf({ origin: [3.6, 37.5, -3], ray: [-1, 0, 0] })]
    expect([z.face, x.face]).toEqual([HIT_WALL_Z, HIT_WALL_X])
  })

  test('starts from the nearest point of the room where glass overhangs it', () => {
    const proud = hitOf(look(10, 0, [0, 37.5, 1.5]))
    expect(proud.face).toBe(HIT_WALL_Z)
    expect(proud.at[0]).toBeCloseTo(hitOf(look(10)).at[0]!, 3)
    for (const at of [
      [0, 40, 1],
      [9, 37, 0.5],
      [0, 20, 0],
    ])
      for (const v of hitOf(look(25, 6, at)).at) expect(Number.isFinite(v)).toBe(true)
    // Straight along the axes too, where a slope is zero.
    expect(hitOf({ origin: [0, 37.5, 0], ray: [0, 0, -1] }).at.every(Number.isFinite)).toBe(true)
  })
})

describe('the light in a far room', () => {
  const warm = [1, 0.7, 0.4]
  const views = [look(0), look(0, -30), look(0, 30), look(50), look(-25, 6)]

  test('goes out with the lamps, and takes their colour and strength', () => {
    for (const view of views) {
      expect(shade(view, {})).toEqual([0, 0, 0])
      const lit = shade(view, { lamp: warm })
      expect(luma(lit)).toBeGreaterThan(0.02)
      const cool = shade(view, { lamp: [0.4, 0.7, 1] })
      expect(lit[0]! / lit[2]!).toBeCloseTo((cool[0]! / cool[2]!) * (1 / 0.4 / 0.4), 4)
      const half = shade(view, { lamp: warm.map((v) => v / 2) })
      for (const i of [0, 1, 2]) expect(half[i]!).toBeCloseTo(lit[i]! / 2, 6)
    }
  })

  test('keeps a dim shaded depth by day with every lamp off', () => {
    // The floor 1 m inside the glass, then 5 m inside: the curtains share their light.
    const [near, back] = [67.5, 13.5].map((up) =>
      luma(shade(look(0, up, [2.6, 37.5, 0]), { day: [1, 1, 1] })),
    )
    expect(back!).toBeGreaterThan(0.05)
    expect(near!).toBeGreaterThan(back! * 1.2)
  })

  test('has bright lenses only on the ceiling, only when lit', () => {
    // Downlights every 2.4 m along the facade: one straight ahead, 1.5 m in, and none 1.2 m beside it.
    const white = { lamp: [1, 1, 1] }
    const [under, beside] = [0, 1.2].map((x) => look(0, -45, [x, 37.5, 0]))
    expect(luma(shade(under!, white))).toBeGreaterThan(5)
    expect(luma(shade(beside!, white))).toBeLessThan(0.5)
    expect(shade(under!, {})).toEqual([0, 0, 0])
    expect(luma(shade(look(0, 45), white))).toBeLessThan(1)
  })

  test('changes with the side it is seen from, as a flat picture would not', () => {
    // The whole pane, from its foot to its head: a calm back wall alone hardly moves.
    const pane = (degrees: number, seed: number) =>
      [36.4, 37.1, 37.8, 38.5].flatMap((y) =>
        Array.from({ length: 13 }, (_, i) =>
          luma(shade(look(degrees, 2, [-3 + i * 0.5, y, 0]), { lamp: [1, 1, 1], seed })),
        ),
      )
    for (const seed of [0, 7, 14, 21, 28]) {
      const [left, right] = [pane(-40, seed), pane(40, seed)]
      const moved = left.reduce((sum, v, i) => sum + Math.abs(v - right[i]!), 0)
      expect(moved / left.reduce((a, b) => a + b, 0)).toBeGreaterThan(0.08)
    }
  })

  test('loses the detail finer than a pixel, whatever the room', () => {
    // Bends in the light over 2 cm across the drapes at the end of the glass: their pleats.
    const relief = (texel: number) => {
      let sum = 0
      for (let room = 0; room < 5; room++) {
        const row = Array.from({ length: 21 }, (_, i) =>
          luma(
            shade(look(20, -2, [-3.55 + i * 0.02, 37.5, 0]), {
              lamp: [1, 1, 1],
              texel,
              seed: room * 7,
            }),
          ),
        )
        for (let i = 1; i < 20; i++) sum += Math.abs(row[i - 1]! - 2 * row[i]! + row[i + 1]!)
      }
      return sum
    }
    expect(relief(0.6)).toBeLessThan(relief(0.02) * 0.4)
  })
})

describe('the finishes of the real room', () => {
  const read = (part: 'hue' | 'level') =>
    cpuNode({ bounce: 'vec3', glow: 'vec3' }, ({ bounce, glow }) => {
      const finish = roomFinishNode(bounce, glow)
      return part === 'hue' ? finish.xyz : vec3(finish.w)
    })
  const [hueOf, levelOf] = [read('hue'), read('level')]
  /** What the room table holds for `lit` warm lamps in a room of this hue. */
  const table = (hue: Color | undefined, lit = 4) => {
    const lamp = new Color(1, 0.72, 0.42)
    const lamps = [0, 1, 2, 3].map((i) => ({ color: lamp, intensity: 6, on: i < lit }))
    const glow = tintBounced(lamp.clone(), hue, LAMP_BOUNCED).multiplyScalar(6 * lit)
    return {
      bounce: tintBounced(lampBounce(lamps, 90), hue).toArray(),
      glow: glow.multiplyScalar(1 / Math.max(1, (glow.r + glow.g + glow.b) * 0.33)).toArray(),
    }
  }
  const ofHue = (r: number, g: number, b: number) => {
    const hue = new Color(r, g, b)
    return hue.multiplyScalar(1 / luminance(hue))
  }

  test('come back from the light its lamps bounce, whatever colour the lamps are', () => {
    for (const hue of [ofHue(1.18, 0.97, 0.82), ofHue(0.79, 1.05, 1.14), ofHue(1, 1, 1)])
      for (const [i, v] of hueOf(table(hue)).entries()) expect(v).toBeCloseTo(hue.toArray()[i]!, 1)
  })

  test('leave no tint while they are unknown or the lamps are off', () => {
    for (const v of hueOf(table(undefined))) expect(v).toBeCloseTo(1, 4)
    expect(hueOf(table(ofHue(1.18, 0.97, 0.82), 0))).toEqual([1, 1, 1])
  })

  test('are dimmer the fewer lamps are lit, and dark with none', () => {
    const [none, half, all] = [0, 2, 4].map((lit) => levelOf(table(undefined, lit))[0]!)
    expect(none).toBe(0)
    expect(half!).toBeGreaterThan(0.1)
    expect(half!).toBeLessThan(all! * 0.9)
  })

  test('colour its walls and floor', () => {
    const warm = { day: [1, 1, 1], hue: [1.24, 0.96, 0.66], seed: OAK_FLOOR }
    const cool = { ...warm, hue: [0.79, 1.05, 1.14] }
    for (const view of [look(0), look(0, 30, [2.8, 36.8, 0])]) {
      const [w, c] = [shade(view, warm), shade(view, cool)]
      expect(w[0]! / w[2]!).toBeGreaterThan((c[0]! / c[2]!) * 1.5)
    }
  })
})

test('binds nothing: no texture, no sampler', async () => {
  const { buildFragment } = await import('./__tests__/node-cpu')
  const { vec4 } = await import('three/tsl')
  const view = { origin: vec3(0), ray: vec3(0, 0, -1), low: vec3(-1), size: vec3(2) }
  const light = {
    room: int(-1),
    facing: float(1),
    texel: float(0.04),
    hue: vec3(1),
    seed: float(5),
    lamp: vec3(1),
    day: vec3(0),
  }
  const { fragmentShader } = buildFragment(vec4(roomInteriorNode({ ...view, ...light }), 1))
  expect(fragmentShader).not.toMatch(/texture|sampler/)
})

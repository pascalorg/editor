import { afterEach, describe, expect, test } from 'bun:test'
import { float, Loop, max, select, vec2, vec3 } from 'three/tsl'
import { Mesh, MeshStandardNodeMaterial, PlaneGeometry } from 'three/webgpu'
import { cpuNode } from './__tests__/node-cpu'
import { coverField, shaders } from './__tests__/rain-shaders'
import {
  glassFrame,
  glassRainSurface,
  glassRegimes,
  impactRings,
  runningWater,
} from './glass-rain-orientation'
import { installDaylightMaterialHooks } from './material-hooks'
import { bindRainCover, setRainProgram } from './weather-rain'

type N = any
type V = number[]
const dot = (a: V, b: V) => a.reduce((sum, v, i) => sum + v * b[i]!, 0)
const minus = (a: V) => a.map((v) => -v)
const S = Math.SQRT1_2
const WINDOW = [0, 0, 1]
const ROOF_WINDOW = [0, S, S]
const ROOFLIGHT = [0, 1, 0]
/** Metres a second on a vertical pane. */
const RUN = 0.26
/** Points along a side of the squares of a pane that are looked at. */
const SIDE = 36

const pane = { normal: 'vec3' } as const
const down = cpuNode(pane, ({ normal }) => glassFrame(normal).down)
const across = cpuNode(pane, ({ normal }) => glassFrame(normal).across)
const pace = cpuNode(pane, ({ normal }) => {
  const { slope, speed } = glassFrame(normal)
  return vec3(slope, speed, 0)
})
const regimes = cpuNode(pane, ({ normal }) => {
  const { running, level, pooled } = glassRegimes(normal)
  return vec3(running, level, pooled)
})
/** Every direction, some 8° apart, and none halfway between two facets. */
const sphere = Array.from({ length: 607 }, (_, i) => {
  const y = 1 - (2 * (i + 0.5)) / 607
  const turn = i * 2.399963
  const flat = Math.sqrt(1 - y * y)
  return [flat * Math.cos(turn), y, flat * Math.sin(turn)]
})

describe('the way down a pane', () => {
  test('is world down, laid on the glass', () => {
    for (const normal of [WINDOW, ROOF_WINDOW, [S, 0, S], [1, 0, 0], [-S, S, 0], [-0.6, 0, 0.8]]) {
      const [, y] = normal as [number, number, number]
      const slope = Math.sqrt(1 - y * y)
      const laid = [0, -1, 0].map((v, i) => (v + normal[i]! * y) / slope)
      const found = down({ normal })
      // Facets are 14° apart: a pane between two of them is a few degrees off.
      expect(dot(found, laid)).toBeGreaterThan(normal[0] === -0.6 ? 0.98 : 1 - 1e-6)
      if (normal[0] !== -0.6) expect(pace({ normal })[0]).toBeCloseTo(slope, 6)
    }
  })

  test('is a frame on any pane, the same from both of its sides', () => {
    for (const normal of sphere) {
      const [d, a] = [down({ normal }), across({ normal })]
      expect(dot(d, d)).toBeCloseTo(1, 6)
      expect(dot(a, a)).toBeCloseTo(1, 6)
      expect(dot(a, d)).toBeCloseTo(0, 6)
      expect(a[1]).toBeCloseTo(0, 6)
      expect(d[1]).toBeLessThan(1e-6)
      expect(Math.abs(dot(d, normal))).toBeLessThan(0.36)
      expect(dot(down({ normal: minus(normal) }), d)).toBeCloseTo(1, 6)
      expect(dot(across({ normal: minus(normal) }), a)).toBeCloseTo(1, 6)
    }
  })

  test('does not shake with the last digits of the normal of a flat pane', () => {
    for (const normal of [WINDOW, ROOF_WINDOW, ROOFLIGHT, [-1, 0, 0]]) {
      const frame = [down({ normal }), across({ normal })]
      for (const e of [-1e-5, 1e-5]) {
        const near = normal.map((v, i) => v + e * (i + 1))
        expect([down({ normal: near }), across({ normal: near })]).toEqual(frame)
      }
    }
  })

  test('is slower the closer to level, and leads nowhere on a level pane', () => {
    expect(pace({ normal: WINDOW })[1]).toBeCloseTo(RUN, 6)
    expect(pace({ normal: ROOF_WINDOW })[1]).toBeCloseTo(RUN * S ** 1.3, 6)
    expect(pace({ normal: ROOFLIGHT })).toEqual([0, 0, 0])
  })
})

describe('the kinds of water', () => {
  test('blend from a window to a rooflight without a step', () => {
    const at = (tilt: number) => regimes({ normal: [Math.sqrt(1 - tilt * tilt), tilt, 0] })
    expect(at(0)).toEqual([1, 0, 0])
    expect(at(S).slice(0, 2)).toEqual([1, 0])
    expect(at(S)[2]).toBeGreaterThan(0.6)
    expect(at(1)).toEqual([0, 1, 1])
    expect(at(0.93)[0]).toBe(0)
    let before = at(0)
    for (let tilt = 0.01; tilt <= 1; tilt += 0.01) {
      const now = at(tilt)
      for (const i of [0, 1, 2]) expect(Math.abs(now[i]! - before[i]!)).toBeLessThan(0.12)
      expect(now[0]!).toBeLessThanOrEqual(before[0]!)
      expect(now[2]!).toBeGreaterThanOrEqual(before[2]!)
      expect(now[0]! + now[1]!).toBeCloseTo(1, 9)
      before = now
    }
  })

  const yes = (test: N) => select(test, 1, 0) as N
  /**
   * Of a square of a pane, some 40 cm wide and long after the rain began: the share inside of drops,
   * the share under clear water, and the share whose drops are others `later` seconds on.
   */
  const surveyAt = cpuNode(
    {
      ...pane,
      later: 'float',
      exposure: 'float',
      rain: 'float',
      footprint: 'float',
      stride: 'float',
    },
    ({ normal, later, exposure, rain, footprint, stride }) => {
      const { across, down } = glassFrame(normal)
      const at = (point: N, time: N) =>
        glassRainSurface({
          ...{ point, normal, time, exposure, intensity: rain },
          ...{ footprint, wetness: float(1) },
        } as N).cover as N
      const sum = vec3(0).toVar()
      Loop(SIDE * SIDE, ({ i }) => {
        const x = float(i.mod(SIDE)).mul(stride).add(0.3)
        const y = float(i.div(SIDE)).mul(stride).add(1)
        const point = across.mul(x).add(down.mul(y)).toVar()
        const [now, then] = [at(point, float(600)).toVar(), at(point, later.add(600)).toVar()]
        const other = now.x.sub(then.x).abs().greaterThan(0.3)
        sum.addAssign(vec3(yes(now.x.greaterThan(0.5)), yes(now.y.greaterThan(0.5)), yes(other)))
      })
      return sum.div(SIDE * SIDE)
    },
  )
  type Look = { normal: V; later: number; exposure: number; rain: number }
  const survey = (look: Look, footprint = 0.001, stride = 0.007) =>
    surveyAt({ ...look, footprint, stride })
  const [window, slope, level] = [WINDOW, ROOF_WINDOW, ROOFLIGHT].map((normal) =>
    survey({ normal, later: 0.03, exposure: 1, rain: 1 }),
  ) as [V, V, V]

  test('runs on a window, creeps on a roof window and stands on a rooflight', () => {
    expect(window[2]!).toBeGreaterThan(0.008)
    expect(slope[2]!).toBeGreaterThan(0.002)
    expect(slope[2]!).toBeLessThan(window[2]!)
    // No water runs there (above): all that changes is a bead that dries where it stands.
    expect(level[2]!).toBeLessThan(window[2]! / 8)
  })

  test('streams in broad rivulets where a drop is finer than a pixel, and not across a street', () => {
    const look = { normal: WINDOW, later: 0.1, exposure: 1, rain: 1 }
    const [hall, street] = [0.02, 0.06].map((footprint) => survey(look, footprint, 0.05)) as [V, V]
    // From 15 m away, on a screen of 720 lines: no less water, and it moves.
    expect(hall[1]!).toBeGreaterThan(0.02)
    expect(hall[2]!).toBeGreaterThan(0)
    expect(hall[1]!).toBeLessThan(0.5)
    expect(street).toEqual([0, 0, 0])
  })

  test('pools only on a level pane, and beads swell with the tilt', () => {
    expect(level[1]! - level[0]!).toBeGreaterThan(0.1)
    expect(slope[0]!).toBeGreaterThan(window[0]!)
    // Most of a wet window is still glass to look through.
    for (const [, clear] of [window, slope]) expect(clear!).toBeLessThan(0.35)
  })

  test('is little under an eave, and none where no rain comes', () => {
    const eave = survey({ normal: WINDOW, later: 0, exposure: 0.35, rain: 1 })
    expect(eave[1]!).toBeGreaterThan(0)
    expect(eave[1]!).toBeLessThan(window[1]! / 2)
    for (const normal of [WINDOW, ROOF_WINDOW, ROOFLIGHT])
      expect(survey({ normal, later: 0.03, exposure: 0, rain: 1 })).toEqual([0, 0, 0])
  })

  test('rings open on a level pane, and stop with the rain', () => {
    /** The steepest slope, and the share of the pane where it is another a tenth of a second on. */
    const rings = cpuNode({ rain: 'float' }, ({ rain }) => {
      const [steepest, other] = [float(0).toVar(), float(0).toVar()]
      Loop(SIDE * SIDE, ({ i }) => {
        const at = vec2(i.mod(SIDE) as N, i.div(SIDE) as N).mul(0.02)
        const ring = (time: number) =>
          (impactRings(at, float(0.001), float(0.19), float(time), rain) as N).toVar()
        const [now, then] = [ring(600), ring(600.1)]
        steepest.assign(max(steepest, now.length()))
        other.addAssign(yes(now.sub(then).length().greaterThan(0.02)))
      })
      return vec3(steepest, other.div(SIDE * SIDE), 0)
    })
    const [steepest, other] = rings({ rain: 1 })
    expect(steepest!).toBeGreaterThan(0.1)
    expect(steepest!).toBeLessThan(0.6)
    expect(other!).toBeGreaterThan(0.06)
    expect(rings({ rain: 0 })).toEqual([0, 0, 0])
  })

  test('never climbs, and keeps the pace of its pane', () => {
    const lane = [0.088, 0.62, 11] as const
    /** How far down the one drop of a lane is, its size, and how much of it is near either end. */
    const drop = cpuNode({ column: 'float', travel: 'float' }, ({ column, travel }) => {
      const sum = vec3(0).toVar()
      Loop(100 * 5, ({ i }) => {
        const y = float(i.div(5)).div(100).mul(lane[1]).toVar()
        const x = float(i.mod(5)).mul(0.1).add(0.3).add(column).mul(lane[0])
        const inside = (runningWater(vec2(x, y), float(5e-4), vec3(...lane), travel, float(1)) as N)
          .z
        const end = yes(
          y
            .sub(lane[1] / 2)
            .abs()
            .greaterThan(lane[1] / 2 - 0.05),
        )
        sum.addAssign(vec3(y, 1, end).mul(inside))
      })
      return sum
    })
    const falls: number[] = []
    for (let column = 0; column < 14; column++)
      for (const travel of [5, 5.3]) {
        const [from, to] = [travel, travel + 0.03].map((at) => drop({ column, travel: at }))
        const whole = [from!, to!].every(([, size, end]) => size! > 1 && end === 0)
        if (whole) falls.push((to![0]! / to![1]! - from![0]! / from![1]!) / 0.03)
      }
    expect(falls.length).toBeGreaterThan(12)
    expect(Math.min(...falls)).toBeGreaterThan(0)
    // Stuck at the least, and slipping at the most.
    expect(Math.min(...falls)).toBeLessThan(0.4)
    expect(Math.max(...falls)).toBeGreaterThan(1.5)
    const mean = falls.reduce((a, b) => a + b, 0) / falls.length
    expect(Math.abs(mean - 1)).toBeLessThan(0.25)
  })
})

describe('the program of a wet pane', () => {
  afterEach(() => {
    setRainProgram(false)
    bindRainCover(null)
  })
  const count = (shader: string, pattern: RegExp) => shader.match(pattern)?.length ?? 0
  const build = (wet: boolean, userData: object | null, textures = 48) => {
    installDaylightMaterialHooks()
    bindRainCover(coverField())
    setRainProgram(wet)
    const glass = { transparent: true, opacity: 0.3, roughness: 0.1, color: 0x87ceeb }
    const material = new MeshStandardNodeMaterial(userData ? glass : {})
    if (userData) material.userData = userData
    return shaders(new Mesh(new PlaneGeometry(), material), textures, true).fragmentShader
  }
  const KINDS = { opening: { isGlass: true, isOpeningGlass: true }, interior: { isGlass: true } }

  for (const [kind, data] of Object.entries(KINDS))
    test(`${kind}: no sampler, one more texture at most, each water written once`, () => {
      const [dry, wet] = [build(false, data), build(true, data)]
      expect(count(wet, /: sampler\b/g)).toBe(count(dry, /: sampler\b/g))
      expect(count(wet, /textureSample/g)).toBe(count(dry, /textureSample/g))
      // The rooms have theirs either way. The roofs come where there is room for them.
      expect(count(wet, /: texture_/g)).toBe(count(build(true, data, 16), /: texture_/g) + 1)
      expect(count(wet, /: texture_3d</g)).toBe(0)
      expect(count(wet, /fn \w+ \( at : vec2<f32>, pixel : f32/g)).toBe(3)
      // What rain adds to a pane, for the compiler of a phone or a Mac.
      expect(wet.length - dry.length).toBeLessThan(38_000)
      expect(dry).not.toContain('GlassRain')
    })

  test('a gale drives the rain onto a facade alone: a railing in a hall has no roofless side', () => {
    const [facade, railing] = [build(true, KINDS.opening), build(true, KINDS.interior)]
    for (const [shader, own, other] of [
      [facade, 'rainDriven', 'rainShelter'],
      [railing, 'rainShelter', 'rainDriven'],
    ] as const) {
      expect(shader).toContain(`fn ${own}`)
      expect(shader).not.toContain(other)
    }
  })

  test('takes its derivatives before its first branch', () => {
    const wet = build(true, KINDS.interior)
    const main = wet.slice(wet.indexOf('@fragment'))
    expect(main.indexOf('normalWorldGeometry =')).toBeLessThan(main.indexOf('if ('))
    const branches = main.split('\n').filter((line) => /^\t{2,}/.test(line))
    expect(branches.join('\n')).not.toMatch(/dpd[xy]|fwidth|normalWorldGeometry =/)
  })

  test('leaves the toned output of a pane to be read after three has written it', () => {
    const wet = build(true, KINDS.opening)
    const written = wet.lastIndexOf('\tOutput = ')
    expect(wet.lastIndexOf('Output.w')).toBeGreaterThan(written)
    expect(wet.slice(0, wet.indexOf('\tOutput = '))).not.toContain('Output.w')
  })

  test('is not in the program of a wall', () => {
    expect(build(true, null)).not.toContain('GlassRain')
  })
})

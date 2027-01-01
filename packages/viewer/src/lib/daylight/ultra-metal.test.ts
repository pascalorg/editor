import { describe, expect, test } from 'bun:test'
import { DataUtils, PerspectiveCamera, Vector3, WebGPUCoordinateSystem } from 'three'
import { Fn, specularColorBlended } from 'three/tsl'
import type { NodeBuilder } from 'three/webgpu'
import { cpuNode } from './__tests__/node-cpu'
import { type CpuTexture, compileWgsl } from './__tests__/wgsl-cpu'
import { glossyIndirect } from './glossy-lobe'
import { getSharedLtcTextures } from './ultra-ltc'
import { CELL_FAR, CELL_NEAR, GRID_FAR, GRID_NEAR } from './ultra-sdf-scene'
import { BOUNCE_GAIN, MAX_ALBEDO, traceWgsl } from './ultra-sdf-trace'

type Vec = [number, number, number]
const lum = ([r, g, b]: number[]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
const times = (a: number[], b: number[]) => a.map((v, i) => v * b[i]!)

const BRASS = [0.91, 0.76, 0.42]
const CHROME = [0.55, 0.55, 0.55]
const GLAZE = [0.04, 0.04, 0.04]
const EMERALD = [0.02, 0.1, 0.04]
const WHITE = [3, 3, 3]
const ROUGH = 0.14

/** What the screen shows where the test wants a hit on screen, with its confidence. */
let onScreen = [0, 0, 0, 0]
const source = traceWgsl(false)
const { ultraTrace } = compileWgsl(
  `${source.slice(0, source.indexOf('fn viewPoint('))}
fn viewPoint(uv:vec2f, z:f32, inverse:mat4x4f) -> vec3f {
  let p = inverse * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), z, 1.0);
  return p.xyz / p.w;
}`,
  {
    hizContactReflection: () => onScreen,
    reflect: (i: number[], n: number[]) => {
      const k = 2 * i.reduce((sum, v, axis) => sum + v * n[axis]!, 0)
      return i.map((v, axis) => v - k * n[axis]!)
    },
  } as unknown as Record<string, CpuTexture>,
)

function halfFloat(image: { data: ArrayLike<number>; width: number; height: number }) {
  const { data, width, height } = image
  const at = (x: number, y: number, c: number) =>
    DataUtils.fromHalfFloat(data[(y * width + x) * 4 + c]!)
  return {
    sample: ([u, v]: number[]) =>
      [0, 1, 2, 3].map((c) => at(Math.round(u! * width - 0.5), Math.round(v! * height - 0.5), c)),
  }
}
const { ltc1, ltc2 } = getSharedLtcTextures()
const [lut1, lut2] = [ltc1, ltc2].map((lut) => halfFloat(lut.image as never))

/**
 * A 12 mm pipe stands 5 cm off a wall of lit emerald tiles at x = 0. In the distance field it is a
 * box of 20 cm that no light gets into, which touches the wall.
 */
const PIPE: Vec = [0.05, 1.2, 2]
let wall = EMERALD
const voxels = (cell: number, grid: readonly number[]): CpuTexture => ({
  sample(coord) {
    const p = coord.map((v, i) => (v - 0.5) * cell * grid[i]!)
    const box = Math.max(...p.map((v, i) => Math.abs(v - PIPE[i]!) - 0.1))
    return box < p[0]! ? [0, 0, 0, box] : [...wall, p[0]!]
  },
})
/** The window in the wall at z = 0. */
const window = [
  [2.2, 1.5, 0, 0.9],
  [0, 0, 1, 0.7],
  [...WHITE, 1],
]

const eye = new PerspectiveCamera(50, 1, 0.1, 50)
eye.coordinateSystem = WebGPUCoordinateSystem
eye.position.set(2.6, 1.5, 3)
eye.lookAt(new Vector3(...PIPE))
eye.updateMatrixWorld()
eye.updateProjectionMatrix()

const matrix = ({ elements }: { elements: number[] }) => {
  const columns = [0, 1, 2, 3].map((i) => elements.slice(i * 4, i * 4 + 4))
  return Object.assign([...columns], { columns })
}
const flat = (value: number[]) => ({ size: [1, 1], load: () => value })

const indirect = cpuNode({ light: 'vec3', f0: 'vec3' }, ({ light, f0 }) =>
  Fn(() => {
    specularColorBlended.assign(f0)
    return glossyIndirect({ material: {} } as NodeBuilder, light)
  })(),
)

/** The pixel in the middle of the image: a surface that mirrors `room` before the trace. */
function shade(
  f0: number[],
  normal: Vector3,
  { room = EMERALD, lit = [0, 0, 0], glaze = 1, windows = 1, rough = ROUGH, night = 0 } = {},
) {
  const drawn = times(room, f0)
  const beauty = drawn.map((v, i) => v + lit[i]!)
  const view = normal.clone().transformDirection(eye.matrixWorldInverse).toArray()
  const depth = new Vector3(...PIPE).project(eye).z
  const [r, g, b] = ultraTrace!(
    [0.5, 0.5],
    1,
    0,
    flat(depth as unknown as number[]),
    flat([...view.map((v) => v * 0.5 + 0.5), 1]),
    flat([...beauty, 1]),
    flat([...indirect({ light: drawn, f0 }), rough]),
    flat([0, lum(f0), 0, 0]),
    ...[null, null, null],
    matrix(eye.projectionMatrix),
    matrix(eye.projectionMatrixInverse),
    matrix(eye.matrixWorld),
    [0, 0, 0],
    [0, 0, 0],
    voxels(CELL_NEAR, GRID_NEAR),
    voxels(CELL_FAR, GRID_FAR),
    { sample: () => [0, 0, 0, 1] },
    { sample: () => [0, 0, 0, 1] },
    null,
    [0, 1, 0],
    [0, 0, 0],
    1,
    flat([0, 0, 0, 0]),
    { load: ([x]: number[]) => window[x!]! },
    windows,
    lut1,
    lut2,
    null,
    WHITE,
    1,
    glaze,
    1,
    0.5,
    flat([0, 0, 0, 1]),
    night,
  ) as number[]
  return { before: beauty, after: beauty.map((v, i) => v + [r!, g!, b!][i]!) }
}

/** Normals all round the half of the pipe the eye sees. */
const facing = eye.position.clone().sub(new Vector3(...PIPE))
const around = Array.from({ length: 24 }, (_, i) => (i / 24) * 2 * Math.PI)
  .map((angle) => new Vector3(Math.cos(angle), 0, Math.sin(angle)))
  .filter((normal) => normal.dot(facing) > 0.3 * facing.length())
const gleam = (f0: number[]) =>
  around
    .map((normal) => shade(f0, normal).after)
    .reduce((best, pixel) => (lum(pixel) > lum(best) ? pixel : best))

describe('a thin metal pipe beside a tiled wall', () => {
  test('mirrors the window in the colour of its metal, whatever the colour of the room', () => {
    const brass = gleam(BRASS)
    // Bright enough to be the window and not the tiles.
    expect(lum(brass)).toBeGreaterThan(10 * lum(times(EMERALD, BRASS)))
    expect(brass[1]! / brass[0]!).toBeCloseTo(BRASS[1]! / BRASS[0]!, 1)
    expect(brass[2]! / brass[0]!).toBeCloseTo(BRASS[2]! / BRASS[0]!, 1)
    const chrome = gleam(CHROME)
    for (const channel of chrome) expect(channel / chrome[0]!).toBeCloseTo(1, 1)
  })

  test('mirrors what is on screen in that colour too', () => {
    onScreen = [...WHITE, 1]
    const { after } = shade(BRASS, facing.clone().normalize(), { windows: 0 })
    onScreen = [0, 0, 0, 0]
    expect(after[2]! / after[0]!).toBeCloseTo(BRASS[2]! / BRASS[0]!, 1)
    expect(lum(after)).toBeCloseTo(lum(times(WHITE, BRASS)), 1)
  })

  test('mirrors a lamp too bright for the trace in its colour, no brighter than the limit', () => {
    const lamp = [12, 9.6, 6.6]
    const options = { windows: 0, room: [0.02, 0.02, 0.015] }
    onScreen = [...lamp, 1]
    const { before, after } = shade(BRASS, facing.clone().normalize(), options)
    onScreen = [Infinity, Infinity, Infinity, 1]
    const infinite = shade(BRASS, facing.clone().normalize(), options)
    onScreen = [0, 0, 0, 0]
    const gold = times(lamp, BRASS)
    expect(after[1]! / after[0]!).toBeCloseTo(gold[1]! / gold[0]!, 2)
    expect(after[2]! / after[0]!).toBeCloseTo(gold[2]! / gold[0]!, 2)
    expect(after[0]! - before[0]!).toBeCloseTo(5, 6)
    for (const [i, v] of infinite.after.entries())
      expect(v - infinite.before[i]!).toBeLessThanOrEqual(5)
  })

  test('keeps its reflection of the room: neither the wall nor its own box covers it', () => {
    const room = [0.6, 0.55, 0.5]
    const away = around.filter((normal) => facing.clone().negate().reflect(normal).x > 0)
    expect(away.length).toBeGreaterThan(4)
    for (const normal of away) {
      const { before, after } = shade(BRASS, normal, { room, windows: 0 })
      expect(lum(after)).toBeGreaterThan(0.9 * lum(before))
    }
  })
})

test('the bounce light on a lit metal is in its colour, and never more than comes in', () => {
  const towardsWall = new Vector3(-0.2, 0, 1).normalize()
  const bounce = (f0: number[]) => {
    // Rough enough to leave the reflections out.
    const options = { room: [0.01, 0.01, 0.01], lit: times([0.8, 0.8, 0.8], f0), rough: 0.8 }
    wall = [0, 0, 0]
    const dark = shade(f0, towardsWall, options).after
    wall = [1, 1, 1]
    const bright = shade(f0, towardsWall, options).after
    wall = EMERALD
    return bright.map((v, i) => v - dark[i]!)
  }
  const brass = bounce(BRASS)
  expect(brass[2]! / brass[0]!).toBeCloseTo(BRASS[2]! / BRASS[0]!, 1)
  const red = bounce([1, 0.05, 0.05])
  expect(red[0]!).toBeGreaterThan(0.1)
  expect(red[0]!).toBeLessThan(MAX_ALBEDO * BOUNCE_GAIN)
})

test('the glaze that brightens a mirrored window is for tiles, not for metal', () => {
  const mirrored = (f0: number[], glaze: number) =>
    Math.max(...around.map((normal) => lum(shade(f0, normal, { glaze }).after)))
  expect(mirrored(BRASS, 4)).toBe(mirrored(BRASS, 1))
  expect(mirrored(GLAZE, 4)).toBeGreaterThan(2 * mirrored(GLAZE, 1))
})

test('at night a tile mirrors the pane and its frame alike, and a metal both as they are', () => {
  const brightest = (f0: number[], options: object) =>
    Math.max(...around.map((normal) => lum(shade(f0, normal, options).after)))
  const physical = brightest(GLAZE, {})
  const boosted = brightest(GLAZE, { night: 1 })
  expect(boosted).toBeGreaterThan(5 * physical)
  // Never brighter than the window itself.
  expect(boosted).toBeLessThan(lum(WHITE))
  expect(brightest(BRASS, { night: 1 })).toBeCloseTo(brightest(BRASS, {}), 6)

  // On screen the mirror finds the drawn frame: only where the ray meets a window is it boosted.
  const mirrored = around.reduce((best, normal) =>
    lum(shade(GLAZE, normal).after) > lum(shade(GLAZE, best).after) ? normal : best,
  )
  onScreen = [...WHITE, 1]
  const frame = lum(shade(GLAZE, mirrored, { night: 1 }).after)
  const elsewhere = lum(shade(GLAZE, mirrored, { night: 1, windows: 0 }).after)
  onScreen = [0, 0, 0, 0]
  expect(frame).toBeCloseTo(boosted, 1)
  expect(elsewhere).toBeLessThan(0.2 * frame)
})

test('a tile keeps the hue of the room in the reflection the trace replaces', () => {
  expect(indirect({ light: EMERALD, f0: GLAZE })).toEqual(EMERALD)
  const [r, g, b] = indirect({ light: EMERALD, f0: BRASS })
  expect(lum([r!, g!, b!])).toBeCloseTo(lum(EMERALD), 10)
  expect(b! / r!).toBeCloseTo(BRASS[2]! / BRASS[0]!, 10)
})

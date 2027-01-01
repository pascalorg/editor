import { expect, test } from 'bun:test'
import { Color, OrthographicCamera, Scene } from 'three'
import { color, float, uniform, vec3, vec4 } from 'three/tsl'
import { NodeMaterial, QuadMesh, WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu'
import { cpuNode } from './__tests__/node-cpu'
import {
  CAUSTIC_MEAN,
  causticLight,
  shaftLight,
  shaftsBetween,
  snellWindow,
  WATER_ABSORPTION,
  WATER_IOR,
  waterCaustics,
  waterOverBed,
  waterTint,
  waveNormal,
} from './water-caustics'

test('Beer-Lambert transmission starts at unity and composes through successive layers', () => {
  const transmission = (h: number) => WATER_ABSORPTION.map((k) => Math.exp(-k * Math.max(0, h)))
  expect(transmission(-1)).toEqual([1, 1, 1])
  expect(transmission(0)).toEqual([1, 1, 1])
  expect(transmission(1)).toEqual([Math.exp(-0.42), Math.exp(-0.14), Math.exp(-0.06)])
  for (const k of [0, 1, 2]) {
    expect(transmission(3)[k]).toBeCloseTo(transmission(1)[k]! * transmission(2)[k]!, 12)
    expect(transmission(500)[k]).toBeLessThan(1e-12)
  }
})

test('both receiver and surface compile with animated, filtered filaments and no samplers', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  for (const surface of [undefined, { reflection: vec3(0.6, 0.8, 1) }]) {
    const material = new NodeMaterial()
    material.fragmentNode = vec4(waterCaustics(vec3(0.5), uniform(1.2), { surface }), 1)
    const builder = new WGSLNodeBuilder(new QuadMesh(material), renderer) as WGSLNodeBuilder & {
      build(): void
      scene: Scene
      fragmentShader: string
    }
    builder.scene = new Scene()
    builder.camera = new OrthographicCamera()
    builder.build()
    const shader = builder.fragmentShader
    expect(shader).not.toMatch(/: (sampler|texture_)/)
    expect(shader).toContain('exp(')
    expect(shader).toContain('vec3<f32>( 0.42, 0.14, 0.06 )')
    expect(shader.match(/fwidth\(/g)).toHaveLength(2)
    expect(shader).toContain('sin(')
    expect(shader.includes('pow(')).toBe(!!surface)
    material.dispose()
  }
})

const CRITICAL_ANGLE = (Math.asin(1 / WATER_IOR) * 180) / Math.PI

test('seen from below, the sky bends into a window 48.6 degrees round the zenith, and past it nothing leaves the water', () => {
  expect(CRITICAL_ANGLE).toBeCloseTo(48.6, 1)
  const window = cpuNode({ direction: 'vec3', normal: 'vec3' }, ({ direction, normal }) => {
    const { sky, reflected } = snellWindow(direction, normal)
    return vec3(sky.x, sky.y, reflected)
  })
  const at = (degrees: number) => {
    const angle = (degrees * Math.PI) / 180
    const direction = [Math.sin(angle), Math.cos(angle), 0]
    const [x, y, reflected] = window({ direction, normal: [0, 1, 0] }) as [number, number, number]
    return { x, y, reflected }
  }
  expect(at(0)).toMatchObject({ x: 0, y: 1 })
  expect(at(0).reflected).toBeCloseTo(0.0204, 3)
  // Snell's law.
  for (const degrees of [15, 30, 45])
    expect(at(degrees).x).toBeCloseTo(Math.sin((degrees * Math.PI) / 180) * WATER_IOR, 5)
  expect(at(30).reflected).toBeLessThan(0.04)
  expect(at(CRITICAL_ANGLE - 0.05).y).toBeLessThan(0.06)
  // 93 is a ripple turned away from a sight line that grazes the surface: still a mirror, not a gap.
  for (const degrees of [CRITICAL_ANGLE + 0.01, 60, 89, 90, 93])
    expect(at(degrees).reflected).toBeCloseTo(1, 5)
})

test('the caustic net parts red from blue either side of its lines, and spreads as much light as it says', () => {
  const net = cpuNode({ p: 'vec3', t: 'float' }, ({ p, t }) => causticLight(p.xz, t, float(0.002)))
  const seen = Array.from({ length: 160 }, (_, i) =>
    net({ p: [(i * 7.31) % 23, 0, (i * 3.17) % 19], t: i * 0.05 }),
  )
  for (const channel of [0, 1, 2]) {
    const mean = seen.reduce((sum, light) => sum + light[channel]!, 0) / seen.length
    expect(Math.abs(mean - CAUSTIC_MEAN)).toBeLessThan(0.07)
  }
  const parted = seen.map(([red, , blue]) => red! - blue!)
  expect(Math.max(...parted)).toBeGreaterThan(0.15)
  expect(Math.min(...parted)).toBeLessThan(-0.15)
  // Smaller than a pixel, the net is its own average: gone, not shimmering.
  const far = cpuNode({ p: 'vec3' }, ({ p }) => causticLight(p.xz, float(1), float(0.4)))
  expect(far({ p: [3.1, 0, 2.2] })).toEqual([0, 0, 0])
})

test('shafts move light about without adding any, and ripples too small to show flatten out', () => {
  const shaft = cpuNode({ p: 'vec3' }, ({ p }) => vec3(shaftLight(p.xz, float(2))))
  let sum = 0
  for (let i = 0; i < 200; i++) sum += shaft({ p: [(i * 7.31) % 61, 0, (i * 3.17) % 53] })[0]!
  expect(sum / 200).toBeCloseTo(1, 0)
  const normal = (footprint: number) =>
    cpuNode({ p: 'vec3' }, ({ p }) => waveNormal(p.xz, float(1), float(footprint)))({
      p: [1.3, 0, 0.4],
    })
  const tilt = ([x, , z]: number[]) => Math.hypot(x!, z!)
  expect(tilt(normal(0))).toBeGreaterThan(0.02)
  expect(tilt(normal(3))).toBeLessThan(0.1 * tilt(normal(0)))
})

test('a step of the march weighs the shafts it crosses exactly, however many it skips over', () => {
  const step = cpuNode({ from: 'vec3', to: 'vec3' }, ({ from, to }) =>
    vec3(shaftsBetween(from, to)),
  )
  for (const [from, to] of [
    [
      [-0.9, 0.2, 1],
      [0.8, -0.7, 1],
    ],
    [
      [0.3, 0.9, 1.3],
      [0.35, -1, 0.7],
    ],
  ] as const) {
    const walked = Array.from({ length: 400 }, (_, i) => {
      const at = from.map((value, axis) => value + (to[axis]! - value) * ((i + 0.5) / 400))
      const here = [at[0]!, at[1]!, (from[2] + to[2]) / 2] as [number, number, number]
      return step({ from: here, to: here })[0]!
    })
    const mean = walked.reduce((sum, light) => sum + light, 0) / walked.length
    expect(step({ from: [...from], to: [...to] })[0]).toBeCloseTo(mean, 3)
  }
})

test('water is turquoise by the surface and sapphire in the deep', () => {
  const shallow = waterTint(0.8, new Color())
  const deep = waterTint(20, new Color())
  expect(shallow.g / shallow.b).toBeGreaterThan(0.85)
  expect(shallow.r / shallow.g).toBeLessThan(0.2)
  expect(deep.g / deep.b).toBeLessThanOrEqual(0.5)
  expect(deep.b).toBeLessThan(shallow.b)
})

const SAND = new Color('#ccb794').toArray()

/** Colour of the sea over sand this deep, looking straight down. */
function sea(bed: 'drawn' | 'painted', depth: number, bottomLight = 1) {
  const run = (pick: 'albedo' | 'seen') =>
    cpuNode({ depth: 'float', light: 'float' }, ({ depth, light }) =>
      vec3(
        waterOverBed({
          depth,
          path: depth,
          bottomLight: light,
          shallow: color('#49c6bd').rgb,
          deep: color('#095d86').rgb,
          caustics: vec3(0),
          bed,
        })[pick],
      ),
    )({ depth, light: bottomLight }) as [number, number, number]
  return { albedo: run('albedo'), seen: run('seen')[0] }
}

test('the sea is clear over the sand at its edge, turquoise over a shelf and blue in the deep', () => {
  const edge = sea('drawn', 0)
  expect(edge.seen).toBeCloseTo(1, 5)
  for (const channel of edge.albedo) expect(channel).toBeCloseTo(0, 5)

  const shelf = sea('painted', 2.5).albedo
  expect(Math.min(shelf[1], shelf[2])).toBeGreaterThan(3 * shelf[0])
  expect(Math.abs(shelf[1] / shelf[2] - 1)).toBeLessThan(0.35)

  const deep = sea('drawn', 14)
  expect(deep.seen).toBeLessThan(0.01)
  expect(deep.albedo[2]).toBeGreaterThan(1.5 * deep.albedo[1])
  expect(deep.albedo[2]).toBeLessThan(0.7 * shelf[2])
})

test('a bed seen through the sheet and one painted on it look the same, and off the shelf neither shows', () => {
  for (const depth of [0.2, 0.8, 2, 5]) {
    const drawn = sea('drawn', depth)
    const painted = sea('painted', depth).albedo
    for (const i of [0, 1, 2])
      expect(drawn.albedo[i]! + drawn.seen * SAND[i]!).toBeCloseTo(painted[i]!, 5)
  }
  expect(sea('drawn', 2, 0).seen).toBe(0)
})

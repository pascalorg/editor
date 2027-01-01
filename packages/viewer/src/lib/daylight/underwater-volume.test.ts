import { afterEach, describe, expect, test } from 'bun:test'
import {
  BufferGeometry,
  Color,
  Data3DTexture,
  Float32BufferAttribute,
  Group,
  Matrix4,
  Mesh,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  Vector3,
} from 'three'
import { float, mix, screenUV, uniform, vec2, vec3, vec4 } from 'three/tsl'
import { type Node, PassNode } from 'three/webgpu'
import { buildGuardedCompositedScene } from '../../components/viewer/composited-scene'
import {
  setAmbianceFactor,
  setEarthFactor,
  temporarilyWithoutAmbiance,
  undergroundAmbianceNode,
  undergroundEarthNode,
} from '../underground-ambiance'
import { buildFragment, cpuPass } from './__tests__/node-cpu'
import type { CpuTexture } from './__tests__/wgsl-cpu'
import { setActiveDaylightAtmosphere } from './runtime'
import { CELL_FAR, GRID_FAR } from './ultra-sdf-scene'
import { createSdfVolume } from './ultra-sdf-volume'
import {
  driveUnderwater,
  godRayGain,
  lightUnderwater,
  registerWaterBody,
  SUBMERGE_SECONDS,
  underwaterBackdrop,
  underwaterNow,
  underwaterOverScene,
  underwaterOverSky,
  WaterBody,
  waterSurfaceOver,
} from './underwater-volume'
import { bindUnderwaterSdf, DEPTH_EXTINCTION, VIEW_EXTINCTION } from './water-caustics'

const SIZE = 24
const NOON = { elevation: 55, sunIntensity: 3.2, sunColor: new Color(1, 0.98, 0.95) }
const NIGHT = { elevation: -14, sunIntensity: 0.18, sunColor: new Color(0.6, 0.7, 1) }
const DRY_LOOK = { weight: float(0), colour: () => vec3(0) }
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length
const spread = (values: number[]) => Math.max(...values) - Math.min(...values)

/** The eye at `y` under a surface at 0, looking `pitch` up and `yaw` round, the sun over +X. */
function dive(y: number, pitch: number, yaw = 0, light: typeof NOON = NOON) {
  const camera = new PerspectiveCamera(60, 1, 0.1, 1000)
  camera.position.y = y
  camera.rotation.set((pitch * Math.PI) / 180, (yaw * Math.PI) / 180, 0, 'YXZ')
  camera.updateMatrixWorld(true)
  driveUnderwater(y < 0 ? 0 : null, y, 1, 0)
  const height = Math.max(0.5, Math.sin((light.elevation * Math.PI) / 180))
  lightUnderwater(camera, {
    ...light,
    sunDirection: new Vector3(Math.sqrt(1 - height * height), height, 0),
    skyColor: light === NIGHT ? new Color(0.002, 0.006, 0.015) : new Color(0.26, 0.38, 0.58),
  })
  return camera
}

// The CPU runner has no screen derivatives. Every surface shown to it here is a level floor.
Object.assign(globalThis, { _dpdx: () => [1, 0, 0], _dpdy: () => [0, 0, 1] })

function pixels(node: Node<'vec3'>, textures = new Map<Data3DTexture, CpuTexture>()) {
  const run = cpuPass(vec4(node, 1), [SIZE, SIZE], textures)
  const out: number[][] = []
  for (let y = 1; y < SIZE; y += 3) for (let x = 1; x < SIZE; x += 3) out.push(run(x, y))
  return out
}

/** What the composite's `mix` makes of a floor of this colour at `floorY`. */
function floorSeen(camera: PerspectiveCamera, floorY: number, colour: number, dry = DRY_LOOK) {
  const inverse = uniform(camera.projectionMatrixInverse)
  const world = uniform(camera.matrixWorld)
  const ndc = vec2(screenUV.x, screenUV.y.oneMinus()).mul(2).sub(1)
  const ray = world.mul(vec4(inverse.mul(vec4(ndc, 1, 1)).xyz, 0)).xyz
  const at = uniform(camera.position).add(ray.mul(float(floorY - camera.position.y).div(ray.y)))
  return mix(vec3(colour), underwaterBackdrop(dry.colour()), underwaterOverScene(at, dry))
}
const skySeen = () => mix(vec3(0), underwaterBackdrop(vec3(0)), underwaterOverSky(DRY_LOOK))
const channel = (seen: number[][], i: number) => seen.map((pixel) => pixel[i]!)
const means = (seen: number[][]) => [0, 1, 2].map((i) => mean(channel(seen, i)))

afterEach(() => {
  driveUnderwater(null, 0, 0, 0)
  setAmbianceFactor(0)
  setEarthFactor(0)
  bindUnderwaterSdf(null)
  setActiveDaylightAtmosphere(null)
})

describe('where the water is', () => {
  // The registry is the module's: a suite sharing the process may leave a pool at the origin.
  const AWAY = 500
  const never = () => false
  function sheet(y: number, x0: number, x1: number, depth?: (x: number) => number) {
    const geometry = new BufferGeometry()
    const corners = [
      [x0, -5],
      [x1, -5],
      [x1, 5],
      [x0, 5],
    ] as const
    geometry.setAttribute(
      'position',
      new Float32BufferAttribute(
        corners.flatMap(([x, z]) => [x, 0, z]),
        3,
      ),
    )
    geometry.setIndex([0, 1, 2, 0, 2, 3])
    if (depth)
      geometry.setAttribute(
        'waterDepth',
        new Float32BufferAttribute(
          corners.map(([x]) => depth(x)),
          1,
        ),
      )
    const mesh = new Mesh(geometry)
    mesh.position.set(AWAY, y, 0)
    return mesh
  }
  const at = (x: number, y: number, z = 0) => ({ x: AWAY + x, y, z })

  test('a pool holds water between its bed and its surface, inside its own outline, and in a room too', () => {
    const release = registerWaterBody(new WaterBody(sheet(-0.1, 0, 4), false, () => -1.6))
    expect(waterSurfaceOver(at(2, -0.9), 0, () => true)).toBeCloseTo(-0.1)
    expect(waterSurfaceOver(at(2, 0.4), 0, never)).toBeNull()
    expect(waterSurfaceOver(at(2, -1.7), 0, never)).toBeNull()
    expect(waterSurfaceOver(at(-0.2, -0.9), 0, never)).toBeNull()
    expect(waterSurfaceOver(at(2, -0.9, 5.2), 0, never)).toBeNull()
    release()
    expect(waterSurfaceOver(at(2, -0.9), 0, never)).toBeNull()
  })

  test('the sea leaves dry what is ground, a dry room, or land its sheet only passes under', () => {
    // The coast runs along x = 0: water 6 m deep at 10, and none at -10.
    const sea = sheet(-2.4, -10, 10, (x) => Math.max(0, x * 0.6))
    const release = registerWaterBody(new WaterBody(sea, true))
    expect(waterSurfaceOver(at(8, -4), -6, never)).toBeCloseTo(-2.4)
    // Past the lot no bed is drawn: it goes as deep as the eye does.
    expect(waterSurfaceOver(at(8, -30), Number.NEGATIVE_INFINITY, never)).toBeCloseTo(-2.4)
    expect(waterSurfaceOver(at(8, -7), -6, never)).toBeNull()
    expect(waterSurfaceOver(at(8, -4), 0, never)).toBeNull()
    expect(waterSurfaceOver(at(8, -4), -6, () => true)).toBeNull()
    expect(waterSurfaceOver(at(-10, -4), -6, never)).toBeNull()
    sea.visible = false
    expect(waterSurfaceOver(at(8, -4), -6, never)).toBeNull()
    release()
  })

  test('the sheet is followed as it moves, and an eye resting on it does not flicker', () => {
    const plane = new Mesh(new PlaneGeometry(4, 4))
    plane.rotation.x = -Math.PI / 2
    const group = new Group().add(plane)
    const body = new WaterBody(plane, false)
    const release = registerWaterBody(body)
    group.position.set(AWAY + 20, 3, 0)
    body.follow()
    expect(waterSurfaceOver(at(0, -1), 0, never)).toBeNull()
    expect(waterSurfaceOver(at(20, 2.5), 0, never)).toBeCloseTo(3)
    expect(waterSurfaceOver(at(20, 2.99), 0, never)).toBeNull()
    driveUnderwater(3, 2.9, 1, 0)
    expect(waterSurfaceOver(at(20, 3.01), 0, never)).toBeCloseTo(3)
    expect(waterSurfaceOver(at(20, 3.03), 0, never)).toBeNull()
    release()
  })
})

test('the dive eases in and out, ends exactly dry, and a capture never wears it', () => {
  const half = SUBMERGE_SECONDS / 2
  expect(driveUnderwater(-2.4, -3, half)).toBe(true)
  expect(underwaterNow().factor).toBeCloseTo(0.5)
  expect(driveUnderwater(-2.4, -3, half)).toBe(false)
  expect(underwaterNow()).toMatchObject({ factor: 1, submerged: true, surfaceY: -2.4 })
  expect(underwaterNow().depth).toBeCloseTo(0.6)
  setAmbianceFactor(0)
  setEarthFactor(0)
  // Open to the pipeline's guards, and nowhere near hiding the ground, which goes at one half.
  for (const node of [undergroundAmbianceNode(), undergroundEarthNode()]) {
    expect(node.value).toBeGreaterThan(0)
    expect(node.value).toBeLessThan(0.002)
  }
  const restore = temporarilyWithoutAmbiance()
  expect(underwaterNow().factor).toBe(0)
  expect(undergroundAmbianceNode().value).toBe(0)
  expect(undergroundEarthNode().value).toBe(0)
  restore()
  expect(underwaterNow().factor).toBe(1)
  driveUnderwater(null, 1, SUBMERGE_SECONDS)
  setAmbianceFactor(0)
  setEarthFactor(0)
  expect(underwaterNow()).toMatchObject({ factor: 0, submerged: false, depth: 0 })
  expect(undergroundAmbianceNode().value).toBe(0)
  expect(undergroundEarthNode().value).toBe(0)
})

test('out of the water the frame passes through unchanged, and a dry basement keeps its slate to the bit', () => {
  const camera = dive(1.7, -30)
  expect(underwaterNow().factor).toBe(0)
  // `mix` by the smallest weight the pass can hand over, toward black.
  for (const [red, green, blue, alpha] of pixels(floorSeen(camera, -2, 0.37)))
    expect([red, green, blue, alpha]).toEqual([
      0.37 * (1 - 1 / 512),
      0.37 * (1 - 1 / 512),
      0.37 * (1 - 1 / 512),
      1,
    ])
  const slate = { weight: float(0.75), colour: () => vec3(0.02, 0.021, 0.022) }
  const dry = [0.02, 0.021, 0.022].map((colour) => 0.37 * 0.25 + colour * 0.75)
  for (const seen of pixels(floorSeen(camera, -2, 0.37, slate)))
    expect(seen.slice(0, 3)).toEqual(dry)
})

test('0.8 m down a pool: turquoise, a bed netted with coloured caustics, and light thrown toward the eye', () => {
  const camera = dive(-0.8, -35)
  const lit = pixels(floorSeen(camera, -2, 1))
  const dark = pixels(floorSeen(camera, -2, 0))
  const kept = lit.map((pixel, i) => pixel.map((value, j) => value - dark[i]![j]!))
  const [red, green, blue] = means(kept) as [number, number, number]
  expect(red).toBeLessThan(0.6 * green)
  expect(green).toBeLessThan(blue)
  const [r, g, b] = means(dark) as [number, number, number]
  expect(r).toBeLessThan(0.25 * g)
  expect(g / b).toBeGreaterThan(0.75)
  // Plain water would keep each channel in proportion from pixel to pixel: the net brightens it
  // past what crosses the water unfocused, and its edges part red from blue.
  const unfocused = Math.exp(-VIEW_EXTINCTION[1] * 1.2 - DEPTH_EXTINCTION[1] * 2)
  expect(Math.max(...channel(kept, 1))).toBeGreaterThan(1.25 * unfocused)
  const fringe = kept.map((pixel) => pixel[0]! / red / (pixel[2]! / blue))
  expect(spread(fringe)).toBeGreaterThan(0.4)

  // Morning light, looked along and against, below the surface's own reflections.
  const morning = { ...NOON, elevation: 30 }
  dive(-0.8, -30, -90, morning)
  const toward = means(pixels(skySeen()))
  dive(-0.8, -30, 90, morning)
  const away = means(pixels(skySeen()))
  expect(toward[1]).toBeGreaterThan(1.1 * away[1]!)
})

test('down the Gulf turquoise turns to deep blue, under a window of sky as wide as Snell’s', () => {
  setActiveDaylightAtmosphere({ skyRadiance: () => vec3(6, 0, 0) })
  const hue = (y: number) => {
    dive(y, -20)
    const [red, green, blue] = means(pixels(skySeen())) as [number, number, number]
    expect(red).toBeLessThan(0.1 * blue)
    return { ratio: green / blue, blue }
  }
  const [near, gulf, deep] = [hue(-1), hue(-8), hue(-20)] as const
  expect(near.ratio).toBeGreaterThan(gulf.ratio)
  expect(gulf.ratio).toBeGreaterThan(1.5 * deep.ratio)
  expect(deep.ratio).toBeLessThan(0.3)
  expect(deep.blue).toBeGreaterThan(0.04)
  expect(deep.blue).toBeLessThan(near.blue)

  // The sky is all red here, and water gives back next to none: red is the window alone.
  const skyAt = (degreesFromZenith: number) => {
    dive(-2, 90 - degreesFromZenith, 90)
    const run = cpuPass(vec4(skySeen(), 1), [SIZE, SIZE], new Map())
    return run(SIZE / 2, SIZE / 2)[0]!
  }
  expect(skyAt(5)).toBeGreaterThan(1.5)
  expect(skyAt(30)).toBeGreaterThan(1.5)
  expect(skyAt(65)).toBeLessThan(0.15)
  expect(skyAt(80)).toBeLessThan(0.15)
})

test('at night there are no rays and no caustics, only calm dark teal', () => {
  for (const elevation of [-60, -14, -10, -1, 0]) expect(godRayGain(elevation, 0.18)).toBe(0)
  expect(godRayGain(40, 3)).toBe(1)
  const camera = dive(-3, 0, -90, NIGHT)
  const open = pixels(skySeen())
  const [red, green, blue] = means(open) as [number, number, number]
  expect(red).toBeLessThan(green)
  expect(green).toBeLessThan(1.2 * blue)
  expect(blue).toBeLessThan(0.05)
  // Along one row nothing varies but the edge of the lens: no shaft, no mote.
  expect(spread(channel(open.slice(24, 32), 1))).toBeLessThan(0.1 * green)
  camera.rotation.x = -0.6
  camera.updateMatrixWorld(true)
  const kept = pixels(floorSeen(camera, -5, 1)).map((pixel) => pixel[2]!)
  expect(Math.max(...kept)).toBeLessThan(1.05)
})

test('solid matter shades the shafts and the caustics where the Ultra volume knows it, and nothing without it', () => {
  const camera = dive(-3, -40)
  const free = means(pixels(floorSeen(camera, -6, 0)))
  // A deck half a metre thick lies on the water: 0 from y = 0 up, open below.
  const deck: CpuTexture = {
    load: ([, y]) => [0, 0, 0, -((y! - GRID_FAR[1] / 2 + 0.5) * CELL_FAR)],
  }
  const field = Object.assign(new Map<Data3DTexture, CpuTexture>(), { get: () => deck })
  const volume = (ready: number) => ({
    ready: { value: ready },
    centre1: { value: new Vector3() },
    cache1: { value: null },
  })
  bindUnderwaterSdf(volume(1))
  const shaded = means(pixels(floorSeen(camera, -6, 0), field))
  expect(shaded[2]).toBeLessThan(0.8 * free[2]!)
  bindUnderwaterSdf(volume(0))
  const pending = means(pixels(floorSeen(camera, -6, 0), field))
  for (const i of [0, 1, 2]) expect(pending[i]).toBeCloseTo(free[i]!, 6)
  bindUnderwaterSdf(null)
  expect(means(pixels(floorSeen(camera, -6, 0)))).toEqual(free)
})

test('one sight line has one colour wherever it falls on the screen: a still frame shows no dither', () => {
  // So narrow a lens that every pixel looks the same way, at mid water where shafts are strongest.
  const camera = dive(-3, -12, 70)
  camera.fov = 1e-4
  camera.updateProjectionMatrix()
  lightUnderwater(camera, null)
  const slope: CpuTexture = { load: ([x, y, z]) => [0, 0, 0, 0.05 * x! + 0.03 * y! - 0.04 * z!] }
  const field = Object.assign(new Map<Data3DTexture, CpuTexture>(), { get: () => slope })
  for (const solid of [false, true]) {
    if (solid)
      bindUnderwaterSdf({
        ready: { value: 1 },
        centre1: { value: new Vector3() },
        cache1: { value: null },
      })
    for (const seen of [floorSeen(camera, -30, 0), skySeen()]) {
      const drawn = pixels(seen, field)
      expect(means(drawn)[2]).toBeGreaterThan(0.05)
      for (const i of [0, 1, 2]) expect(spread(channel(drawn, i))).toBeLessThan(1e-4)
    }
  }
  bindUnderwaterSdf(null)
})

test('the real Ultra volume adds one texture and no sampler, is read as it stands at each draw, and is let go', () => {
  const camera = dive(-3, -40)
  const key = { sunDirection: new Vector3(1, 1, 1), sunIntensity: 2, sunColor: new Color() }
  const volume = createSdfVolume(new PassNode('color', new Scene(), camera), key, {
    staticPresentation: true,
    createWorker: () => null,
    allowTestFallback: true,
  })
  bindUnderwaterSdf(volume)
  const built = buildFragment(vec4(floorSeen(camera, -6, 0), 1))
  expect(built.fragmentShader.match(/: texture_\w+/g)).toEqual([': texture_3d'])
  expect(built.fragmentShader).not.toContain(': sampler')
  const slot = built.uniforms.fragment.find(({ node }) => node.value instanceof Data3DTexture)!
  const draw = () => {
    const { updateNodes } = built as unknown as {
      updateNodes: { isTextureNode?: boolean; update(frame: object): void }[]
    }
    for (const node of updateNodes) if (node.isTextureNode) node.update({})
    return slot.node.value
  }
  const before = slot.node.value
  expect(draw()).toBe(volume.cache1.value)
  bindUnderwaterSdf(null)
  expect(draw()).toBe(before)
  volume.dispose()
})

test('daylight reaches further down than a sight line does along', () => {
  for (const i of [0, 1, 2]) expect(DEPTH_EXTINCTION[i]).toBeLessThan(VIEW_EXTINCTION[i]!)
})

test('the pipeline’s own composite takes the water with no texture or sampler, and reads it after it is written', () => {
  const colour = () => uniform(new Color())
  for (const premultiplied of [false, true]) {
    const { composited } = buildGuardedCompositedScene({
      contentAlpha: float(screenUV.x),
      sceneRgb: vec3(0.3),
      scenePassDepth: { sample: () => vec4(0.5) },
      camProjInv: uniform(new Matrix4()),
      camWorld: uniform(new Matrix4()),
      atmosphere: null,
      backdropUniforms: { background: colour(), haze: colour(), sky: colour(), skyDeep: colour() },
      graded: false,
      gradeRgb: (rgb) => rgb,
      transparentBackground: false,
      premultiplied,
    })
    const shader = buildFragment(vec4(composited, 1)).fragmentShader
    expect(shader).not.toMatch(/: (sampler|texture_)/)
    // The two branches, sky and scene, each hand over once and then mix toward it.
    const writes = [
      ...shader.matchAll(/(nodeVar\d+) = vec4<f32>\( \( mix\(.+ \/ nodeConst\d+ \), 1\.0 \);/g),
    ]
    expect(writes).toHaveLength(2)
    const handed = writes[0]![1]!
    expect(writes[1]![1]).toBe(handed)
    const reads = [...shader.matchAll(new RegExp(`${handed}\\.xyz`, 'g'))]
    expect(reads).toHaveLength(2)
    const order = [...writes, ...reads].sort((a, b) => a.index - b.index)
    expect(order.map((step) => writes.includes(step as never))).toEqual([true, false, true, false])
    // WebGPU rejects derivatives under a condition that differs between pixels.
    const conditions: string[] = []
    for (const line of shader.split('\n')) {
      if (/dpd[xy]\(|fwidth\(/.test(line))
        for (const condition of conditions)
          expect(condition).toMatch(/object\.nodeUniform\d+ > 0\.0/)
      // An `else` stands under its own `if`.
      const closed = /^\s*\}/.test(line) ? conditions.pop() : undefined
      if (/\{\s*$/.test(line)) conditions.push(closed ?? line)
      if (/^\s*fn |^@fragment/.test(line)) conditions.length = 0
    }
    expect(shader).toContain('dpdx(')
    expect(shader).not.toContain('fwidth(')
  }
})

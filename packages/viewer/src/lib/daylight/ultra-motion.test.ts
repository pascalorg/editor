import { describe, expect, test } from 'bun:test'
import {
  Color,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  Vector2,
  Vector3,
  Vector4,
  WebGPUCoordinateSystem,
} from 'three'
import { mrt, output, vec4, velocity } from 'three/tsl'
import { NodeFrame, PassNode, WebGPURenderer } from 'three/webgpu'
import { matrix, plane, screen } from './__tests__/screen-scene'
import { type CpuTexture, compileWgsl } from './__tests__/wgsl-cpu'
import { createSdfTrace, traceWgsl } from './ultra-sdf-trace'
import { SVGF_GLOSSY_WGSL, SVGF_TEMPORAL_WGSL, travelOf } from './ultra-svgf'

type Vec = number[]
type Image = (x: number, y: number) => Vec

const SIZE: [number, number] = [1600, 900]
const HALF = SIZE.map((v) => v / 2) as [number, number]
/** A polished floor before a dark wall with a bright mullion, 2 cm wide, every 60 cm. */
const HALL = [plane('floor', [0, 1, 0], 0), plane('wall', [0, 0, 1], -6)]
const PERIOD = 0.6
const BAR = 0.02
/** What the floor mirrors of the room before the trace. */
const OWN = 0.004
/** A walk at 1.4 m/s, 39 frames a second. */
const STEP = 1.4 / 39

const source = traceWgsl(false)
const { ultraTrace } = compileWgsl(source, {
  reflect: (i: Vec, n: Vec) => {
    const k = 2 * i.reduce((sum, v, axis) => sum + v * n[axis]!, 0)
    return i.map((v, axis) => v - k * n[axis]!)
  },
  sign: (v: Vec) => v.map(Math.sign),
} as unknown as Record<string, CpuTexture>)
const { svgfTemporal } = compileWgsl(SVGF_TEMPORAL_WGSL)
const { svgfGlossy } = compileWgsl(SVGF_GLOSSY_WGSL)
const inputs = [
  ...source.slice(source.indexOf('('), source.indexOf(') ->')).matchAll(/(\w+):/g),
].map(([, name]) => name!)
const flat = (value: Vec) => ({ size: [1, 1], load: () => value })
const centre = (x: number, y: number) => [(x + 0.5) / HALF[0], (y + 0.5) / HALF[1]]

/** Works out a pixel once, when it is asked for. */
function memo(at: Image, width: number): Image {
  const kept = new Map<number, Vec>()
  return (x, y) => {
    const key = y * width + x
    if (!kept.has(key)) kept.set(key, at(x, y))
    return kept.get(key)!
  }
}

/** Someone who looks down the hall. */
function walker(x = 0, z = 0, yaw = 0) {
  const camera = new PerspectiveCamera(60, SIZE[0] / SIZE[1], 0.1, 100)
  camera.coordinateSystem = WebGPUCoordinateSystem
  camera.position.set(x, 1.6, z)
  camera.rotation.set(-0.42, yaw, 0, 'YXZ')
  camera.updateMatrixWorld()
  camera.updateProjectionMatrix()
  return camera
}

/** What the trace adds to one frame of the hall, while no cascade is baked. */
function traced(camera: PerspectiveCamera, rough = 0.12) {
  const view = screen(HALL, camera, SIZE)
  const normal = new Vector3()
  /** Nearest depth of each tile, as `createHiZPyramid` reduces it. */
  const pyramid: Image[] = []
  for (let level = 0; level < 3; level++) {
    const [w, h] = SIZE.map((v) => Math.ceil(v / 2 ** level)) as [number, number]
    const below = pyramid[level - 1] ?? ((x, y) => [view.at(x, y)?.depth ?? 1])
    const reduce: Image = (x, y) => {
      const [x1, y1] = [Math.min(2 * x + 1, w - 1), Math.min(2 * y + 1, h - 1)]
      const tiles = [below(2 * x, 2 * y), below(x1, 2 * y), below(2 * x, y1), below(x1, y1)]
      return [Math.min(...tiles.map(([z]) => z!))]
    }
    pyramid.push(memo(reduce, Math.ceil(w / 2)))
  }
  const [hiz0, hiz1, hiz2] = pyramid.map((tile) => ({ load: ([x, y]: Vec) => tile(x!, y!) }))
  const reflection = view.image((x, y) => [
    OWN,
    OWN,
    OWN,
    view.at(x, y)?.name === 'floor' ? rough : 0.9,
  ])
  const values: Record<string, unknown> = {
    ready: 0,
    hizReady: 1,
    hiz0,
    hiz1,
    hiz2,
    depth: view.depth,
    beauty: view.image((x, y) => {
      const { name, p } = view.at(x, y)!
      const lit = Math.abs(p[0]! - PERIOD * Math.round(p[0]! / PERIOD)) < BAR / 2 ? 4 : 0.05
      const value = name === 'wall' ? lit : 0.02 + OWN
      return [value, value, value, 1]
    }),
    normal: view.image((x, y) => {
      const [a, b, c] = view.at(x, y)!.n
      normal.set(a!, b!, c!).transformDirection(camera.matrixWorldInverse)
      return [...normal.toArray().map((v) => v * 0.5 + 0.5), 1]
    }),
    reflection,
    projection: matrix(camera.projectionMatrix),
    inverse: matrix(camera.projectionMatrixInverse),
    world: matrix(camera.matrixWorld),
    surface: flat([0, 0.04, 0, 0]),
    keyRG: flat([0, 0, 0, 0]),
    shade: flat([0, 0, 0, 1]),
    centre0: [0, 0, 0],
    centre1: [0, 0, 0],
    sun: [0, 1, 0],
    key: [0, 0, 0],
    indoors: 1,
    frameJitter: 0.5,
  }
  const raw = memo((x, y) => {
    const args = { ...values, uv: centre(x, y) }
    return ultraTrace!(...inputs.map((name) => args[name as keyof typeof args] ?? 0)) as Vec
  }, HALF[0])
  return { camera, view, raw, reflection }
}
type Frame = ReturnType<typeof traced>

const texture = (at: Image): CpuTexture => ({
  size: HALF,
  load: ([x, y]: Vec) => at(x!, y!),
  sample([u, v]: Vec) {
    const [px, py] = [u! * HALF[0] - 0.5, v! * HALF[1] - 0.5]
    const [x, y] = [Math.floor(px), Math.floor(py)]
    const [fx, fy] = [px - x, py - y]
    const corners = [at(x, y), at(x + 1, y), at(x, y + 1), at(x + 1, y + 1)]
    const share = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy]
    return corners[0]!.map((_, i) => corners.reduce((sum, c, j) => sum + c[i]! * share[j]!, 0))
  },
})

/** What the filter keeps after `frame`, of a history that ended with `last` seen from `from`. */
function filter(frame: Frame, from: Frame, last: Image) {
  const now = new Vector3()
  const before = new Vector2()
  const speed = frame.view.image((x, y) => {
    const p = new Vector3(...(frame.view.at(x, y)!.p as [number, number, number]))
    now.copy(p).project(from.camera)
    before.set(now.x, now.y)
    now.copy(p).project(frame.camera)
    return [now.x - before.x, now.y - before.y, 0, 0]
  })
  const { camera, raw, reflection } = frame
  const travel = travelOf(
    new Vector4(),
    from.camera.matrixWorld,
    camera,
    camera.projectionMatrix,
  ).toArray()
  const kept = memo(
    (x, y) =>
      svgfTemporal!(
        centre(x, y),
        texture(raw),
        texture(last),
        null,
        speed,
        reflection,
        0,
        0,
      ) as Vec,
    HALF[0],
  )
  const shown = memo(
    (x, y) => svgfGlossy!(centre(x, y), kept(x, y), texture(raw), reflection, travel, 1) as Vec,
    HALF[0],
  )
  return { kept, shown }
}

/** The mirrored mullion on a row of the floor, and the dark on both sides of it. */
const ROW = 230
const COLUMNS = Array.from({ length: 16 }, (_, i) => 392 + i)
const scan = (at: Image) => COLUMNS.map((x) => at(x, ROW)[0]!)
const contrast = (values: Vec) => Math.max(...values) - Math.min(...values)

/** The end of a walk of six frames. */
function walk(camera: (i: number) => PerspectiveCamera, rough?: number) {
  const frames = Array.from({ length: 6 }, (_, i) => traced(camera(i - 5), rough))
  let last: Image = frames[0]!.raw
  let end = { kept: last, shown: last }
  for (let i = 1; i < frames.length; i++) {
    end = filter(frames[i]!, frames[i - 1]!, last)
    last = end.shown
  }
  return { ...end, raw: frames[5]!.raw }
}

test('a polished floor mirrors the screen before any cascade is baked', () => {
  const { raw, view } = traced(walker())
  expect(view.at(2 * COLUMNS[0]!, 2 * ROW)!.name).toBe('floor')
  expect(contrast(scan(raw))).toBeGreaterThan(0.2)
  // The view depth, without which the filter would take the floor for another surface.
  expect(raw(COLUMNS[0]!, ROW)[3]).toBeLessThan(-1)
  // The wall has nothing to mirror, and no light to take from a volume that is not there.
  expect(raw(400, 60).slice(0, 3)).toEqual([0, 0, 0])
})

test('the depth pyramid that finds the reflections is built without a cascade', () => {
  const scene = new Scene()
  const pass = new PassNode('color', scene, new PerspectiveCamera())
  pass.setMRT(mrt({ output, velocity, keyRG: vec4(0) }))
  pass.setSize(32, 24)
  const key = { sunDirection: new Vector3(1, 1, 1), sunIntensity: 2, sunColor: new Color() }
  const effect = createSdfTrace(pass, key, true, {
    staticPresentation: true,
    createWorker: () => null,
  })
  const renderer = new WebGPURenderer({
    canvas: { width: 32, height: 24, style: {} } as HTMLCanvasElement,
  })
  const built: unknown[] = []
  renderer.compute = ((kernel: unknown) => built.push(kernel)) as never
  renderer.render = () => {}
  const frame = new NodeFrame()
  frame.renderer = renderer
  frame.updateBeforeNode = () => {}
  try {
    for (let i = 1; i <= 3; i++) {
      frame.frameId++
      effect.output.updateBefore(frame)
      expect((effect.volume.ready as unknown as { value: number }).value).toBe(0)
      expect(built).toHaveLength(3 * i)
    }
    expect(built.slice(0, 3)).toEqual(effect.hiz.kernels)
    expect(effect.hiz.ready.value).toBe(1)
  } finally {
    effect.dispose()
    pass.dispose()
  }
})

test('the travel of the eye is that of what it looks at, in the units of its lens', () => {
  const lenses = [
    new PerspectiveCamera(60, 16 / 9, 0.1, 100),
    new OrthographicCamera(-8, 8, 4.5, -4.5),
  ]
  for (const camera of lenses) {
    camera.position.set(3, 1.6, 2)
    camera.rotation.set(-0.42, 0.7, 0, 'YXZ')
    camera.updateMatrixWorld()
    const before = camera.matrixWorld.clone()
    const still = new Vector3(1, 0, -4)
    const then = still.clone().project(camera)
    camera.position.add(new Vector3(0.02, 0.001, -0.03))
    camera.updateMatrixWorld()
    const travel = travelOf(new Vector4(), before, camera, camera.projectionMatrix)
    expect(travel.z).toBe(camera instanceof OrthographicCamera ? 1 : 0)
    // As `svgfGlossy` turns it into a distance on the screen.
    const now = still.clone().project(camera)
    const depth = -still.clone().applyMatrix4(camera.matrixWorldInverse).z
    const w = travel.z ? 1 : depth
    const moved = [then.x - now.x, then.y - now.y]
    expect((travel.x - now.x * travel.w) / w).toBeCloseTo(moved[0]!, 3)
    expect((travel.y - now.y * travel.w) / w).toBeCloseTo(moved[1]!, 3)
    camera.rotation.y += 0.1
    before.copy(camera.matrixWorld)
    camera.updateMatrixWorld()
    expect(travelOf(travel, before, camera, camera.projectionMatrix).toArray()).toEqual([
      0,
      0,
      travel.z,
      0,
    ])
  }
})

describe('the reflection of a thin mullion', () => {
  test.each([
    ['sideways', 1],
    ['slowly sideways', 0.25],
  ])('stays whole for someone who walks %s', (_, pace) => {
    const { shown, raw } = walk((i) => walker(i * STEP * pace))
    const [seen, now] = [scan(shown), scan(raw)]
    expect(contrast(seen) / contrast(now)).toBeGreaterThan(0.95)
    // Nothing of where it was in the frames before.
    for (const [i, value] of seen.entries())
      expect(Math.abs(value - now[i]!)).toBeLessThan(0.02 * contrast(now))
  })

  test('keeps the history of the view while it stands still or only turns', () => {
    for (const yaw of [0, 0.02]) {
      const from = traced(walker())
      const { kept, shown } = filter(traced(walker(0, 0, yaw)), from, from.raw)
      expect(scan(shown)).toEqual(scan(kept))
    }
  })

  test('leaves a rough floor its history during a walk', () => {
    const from = traced(walker(), 0.6)
    const { kept, shown } = filter(traced(walker(STEP), 0.6), from, from.raw)
    expect(scan(shown)).toEqual(scan(kept))
  })
})

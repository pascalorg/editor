import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  Box3,
  DirectionalLight,
  MathUtils,
  type Matrix4,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGPUCoordinateSystem,
} from 'three'
import { NodeFrame } from 'three/webgpu'
import { fitShadowToBounds } from '../../components/viewer/lights'
import { resetViewMotion, updateViewMotion } from '../../engine/view-motion'
import { subscribeViewerFrameRequests } from '../frame-demand'
import { markCachedShadows, requestShadowUpdate } from '../shadow-cache'
import { markDerivedGeometryRevision } from '../shadow-urgency'
import { DayNightClock, SUN_STEP_S } from './day-night-clock'
import { attachUltraCsm, ULTRA_CSM_MAX_FAR, ULTRA_CSM_SPLITS_M } from './ultra-csm'

beforeEach(resetViewMotion)
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  resetViewMotion()
})

const TO_SUN = new Vector3(0.45, 0.8, 0.4).normalize()
const tower = (height = 100) => new Box3(new Vector3(-30, 0, -30), new Vector3(30, height, 30))
type Pose = (camera: PerspectiveCamera, step: number) => void

/** A sun as lights.tsx keeps it, over a view that `pose` moves by one step for each frame. */
function view(pose: Pose, { bounds = tower(), reversed = false } = {}) {
  const camera = new PerspectiveCamera(50, 16 / 9, 0.1, 2000)
  // r187 flags every camera it draws with, the shadows' included.
  const depth = { _reversedDepth: reversed }
  Object.assign(camera, { coordinateSystem: WebGPUCoordinateSystem }, depth)
  camera.updateProjectionMatrix()
  const place = (step: number) => {
    pose(camera, step)
    camera.updateMatrixWorld()
  }
  place(0)
  const sun = new DirectionalLight(0xffffff, 3)
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  const scene = new Scene().add(sun, sun.target)
  const frame = new NodeFrame()
  Object.assign(frame, { camera, scene })
  const inputs = {
    geometryRevision: 1,
    shadowSignature: '',
    sunDirection: TO_SUN.clone(),
    shadowRadius: 2,
    bounds,
  }
  const { node: csm, detach } = attachUltraCsm(sun, camera)
  cleanups.push(detach)
  const renderer = { coordinateSystem: WebGPUCoordinateSystem, reversedDepthBuffer: reversed }
  const sync = () => {
    fitShadowToBounds(sun, inputs.bounds, inputs.sunDirection)
    csm.syncInputs(inputs)
  }
  sync()
  csm._init({ camera, renderer })
  for (const { shadow } of csm.lights) Object.assign(shadow.camera, depth)
  /** What the shader samples with, as each map was drawn. */
  const maps: { matrix: Matrix4; projection: Matrix4; bias: number; normalBias: number }[] = []
  const sampling = (i: number) => {
    const { matrix, camera, bias, normalBias } = csm.lights[i]!.shadow
    const projection = camera.projectionMatrix
    return { matrix: matrix.clone(), projection: projection.clone(), bias, normalBias }
  }
  let step = 0
  /** The cascades one beauty render draws. Clears them as r187's shadow pass would. */
  const draw = (steps = 1) => {
    step += steps
    place(step)
    updateViewMotion(camera)
    sync()
    const planned = csm.needsRender()
    csm.updateBefore(frame)
    const drawn = csm.lights.flatMap(({ shadow }, i) => {
      if (!shadow.needsUpdate) return []
      shadow.needsUpdate = false
      maps[i] = sampling(i)
      return [i]
    })
    // The scene walk only lists the casters when it is told to.
    expect(planned).toBe(drawn.length > 0)
    return drawn
  }
  const rest = () => Array.from({ length: 4 }, () => draw(0))
  rest()
  return { camera, sun, csm, inputs, maps, sampling, draw, rest }
}

const walk: Pose = (camera, step) => {
  camera.position.set(0, 1.6, 40 - step * 0.025)
  camera.lookAt(0, 1.6, -200)
}
const run: Pose = (camera, step) => {
  camera.position.set(step * 0.09, 1.6, 60 - step * 0.09)
  camera.lookAt(step * 0.09 + 40, 6, -40)
}
const turn: Pose = (camera, step) => {
  camera.position.set(0, 1.6, 10)
  const angle = MathUtils.degToRad(step * 4.5)
  camera.lookAt(Math.sin(angle) * 50, 1.6, 10 - Math.cos(angle) * 50)
}
const orbit =
  (distance: number, degrees: number): Pose =>
  (camera, step) => {
    const angle = MathUtils.degToRad(step * degrees)
    camera.position.set(Math.sin(angle) * distance, 60, Math.cos(angle) * distance)
    camera.lookAt(0, 45, 0)
  }

/** The depths each eye-following cascade shades, with both halves of its crossfades. */
const [NEAR, MID] = ULTRA_CSM_SPLITS_M
const fade = (edge: number) => 0.125 * (edge / ULTRA_CSM_MAX_FAR) ** 2 * ULTRA_CSM_MAX_FAR
const DEPTHS = [
  [0.2, 10, NEAR + fade(NEAR)],
  [NEAR - fade(NEAR), 80, MID + fade(MID)],
] as const

test('a moving view reads maps that hold all it sees, and seldom draws one', () => {
  /** The cascades of each frame of each path. The depth convention must not change them. */
  const histories: number[][][] = [[], []]
  const paths: [Pose, number, number][] = [
    [walk, 600, 3],
    [run, 600, 8],
    [turn, 20, 8],
    [turn, 160, 60],
    [orbit(80, 1), 40, 4],
    [orbit(150, 1), 40, 6],
    [orbit(300, 2), 40, 14],
    [orbit(300, 9), 40, 40],
  ]
  for (const [i, [pose, frames, most]] of [...paths, ...paths].entries()) {
    const reversed = i >= paths.length
    const t = view(pose, { reversed })
    let draws = 0
    for (let k = 0; k < frames; k++) {
      const drawn = t.draw()
      expect(drawn).not.toContain(2)
      histories[+reversed]!.push(drawn)
      draws += drawn.length
      DEPTHS.forEach((depths, i) => {
        // The shader reads the light's numbers live: they still have to be those of the map.
        expect(t.sampling(i)).toEqual(t.maps[i]!)
        for (const depth of depths) {
          for (const x of [-1, 0, 1]) {
            for (const y of [-1, 0, 1]) {
              const ray = new Vector3(x, y, 0.5).applyMatrix4(t.camera.projectionMatrixInverse)
              const seen = ray.multiplyScalar(-depth / ray.z).applyMatrix4(t.camera.matrixWorld)
              const at = seen.applyMatrix4(t.maps[i]!.matrix)
              expect(Math.min(at.x, at.y, at.z, 1 - at.x, 1 - at.y, 1 - at.z)).toBeGreaterThan(0)
            }
          }
        }
      })
    }
    expect(draws).toBeLessThanOrEqual(most)
  }
  expect(histories[1]).toEqual(histories[0]!)
})

test('a view that comes to rest gets the maps of one that never moved', () => {
  for (const [pose, reversed] of [
    [run, false],
    [run, true],
    [turn, false],
    [turn, true],
    [orbit(300, 2), false],
    [orbit(300, 2), true],
  ] as const) {
    const t = view(pose, { reversed })
    for (let k = 0; k < 40; k++) t.draw()
    const settled = t.rest()
    expect(settled.filter((drawn) => drawn.length)).toEqual([[0, 1]])
    const still = view((camera) => pose(camera, 40), { reversed })
    for (const i of [0, 1]) expect(t.maps[i]).toEqual(still.maps[i]!)
  }
})

test('in motion derived work waits for a still view, and asks for one', () => {
  const requested: string[] = []
  cleanups.push(subscribeViewerFrameRequests((reason) => requested.push(reason)))
  const derived: ((t: ReturnType<typeof view>) => void)[] = [
    () => requestShadowUpdate('tier'),
    ({ inputs }) => markDerivedGeometryRevision(++inputs.geometryRevision),
    ({ sun }) => expect(markCachedShadows([sun], true, null, true, 'visibility')).toBe(false),
  ]
  for (const change of derived) {
    const t = view(walk)
    t.draw()
    t.draw()
    change(t)
    requested.length = 0
    expect(Array.from({ length: 10 }, () => t.draw()).flat()).toEqual([])
    expect(requested).toContain('shadow-deferred')
    expect(t.rest().filter((drawn) => drawn.length)).toEqual([[0, 1, 2]])
  }
})

test('the car under the eye draws the nearest map it reads, and the others once it is still', () => {
  const t = view(walk)
  t.draw()
  for (let k = 0; k < 3; k++) {
    requestShadowUpdate('pose', 'near')
    expect(t.draw()).toEqual([0])
    expect(t.draw()).toEqual([])
  }
  expect(t.rest().filter((drawn) => drawn.length)).toEqual([[0, 1, 2]])

  const night = view(walk)
  night.sun.intensity = 0.18
  night.draw()
  requestShadowUpdate('pose', 'near')
  expect(night.draw()).toEqual([])
  expect(night.rest().filter((drawn) => drawn.length)).toEqual([[2]])
})

test('an edit, a cut and a new sun never wait', () => {
  const urgent: ((t: ReturnType<typeof view>) => void)[] = [
    () => requestShadowUpdate('geometry'),
    ({ inputs }) => (inputs.geometryRevision += 100),
    ({ inputs }) => Object.assign(inputs, { shadowSignature: 'section' }),
    ({ inputs }) => inputs.sunDirection.applyAxisAngle(new Vector3(0, 1, 0), 0.01),
    ({ csm }) => expect(csm.needsRender(true)).toBe(true),
  ]
  for (const change of urgent) {
    const t = view(walk)
    t.draw()
    change(t)
    expect(t.draw()).toEqual([0, 1, 2])
    expect(t.draw()).toEqual([])
  }
})

test('a building measured taller than the maps reach is drawn again, also in motion', () => {
  const t = view(walk)
  t.draw()
  t.inputs.bounds = tower(700)
  expect(t.draw()).toEqual([0, 1, 2])
  expect(t.draw()).toEqual([])
})

test('under the moon the eye reads the map of the building, and no motion draws', () => {
  const t = view(orbit(80, 2))
  t.sun.intensity = 0.18
  t.inputs.sunDirection.set(-0.4, 0.5, -0.3)
  expect(t.draw()).toEqual([2])
  for (let k = 0; k < 40; k++) expect(t.draw()).toEqual([])
  expect(t.rest().flat()).toEqual([])
  requestShadowUpdate('geometry')
  expect(t.draw()).toEqual([2])
  // Dawn: nothing kept the other maps up to date.
  t.sun.intensity = 1
  expect(t.draw()).toEqual([0, 1])
})

test('a key below the horizon never makes the maps follow the eye', () => {
  const t = view(orbit(80, 2))
  t.inputs.sunDirection.set(0.4, -0.2, 0.3)
  expect(t.draw()).toEqual([2])
  for (let k = 0; k < 40; k++) expect(t.draw()).toEqual([])
})

test('a dark key draws nothing, and misses nothing once it shines', () => {
  const t = view(orbit(80, 2))
  t.sun.intensity = 0
  for (let k = 0; k < 40; k++) {
    if (k % 10 === 0) requestShadowUpdate('geometry')
    expect(t.draw()).toEqual([])
  }
  t.sun.intensity = 3
  expect(t.draw()).toEqual([0, 1, 2])
})

test('the running day draws the cascades for each sun it publishes, and none in between', () => {
  const { inputs, draw, rest } = view(walk)
  const clock = new DayNightClock()
  let shown = 600
  let published = 0
  const frames = 120
  for (let i = 0; i < frames; i++) {
    const minutes = clock.advance(shown, 1 / 60)
    if (minutes !== null) {
      published++
      shown = minutes
      inputs.sunDirection.copy(TO_SUN).applyAxisAngle(new Vector3(0, 1, 0), (minutes - 600) / 230)
    }
    expect(draw(0)).toEqual(minutes === null ? [] : [0, 1, 2])
  }
  expect(published).toBeLessThanOrEqual(frames / 60 / SUN_STEP_S + 1)
  // Paused, the maps are drawn for the exact time, once.
  inputs.sunDirection
    .copy(TO_SUN)
    .applyAxisAngle(new Vector3(0, 1, 0), (clock.stop()! + 0.5 - 600) / 230)
  expect(draw(0)).toEqual([0, 1, 2])
  expect(rest()).toEqual([[], [], [], []])
})

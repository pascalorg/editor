import { beforeEach, expect, test } from 'bun:test'
import {
  Box3,
  BoxGeometry,
  type Camera,
  DirectionalLight,
  Group,
  Mesh,
  type Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGPUCoordinateSystem,
} from 'three'
import {
  LightsNode,
  MeshStandardNodeMaterial,
  type Node,
  NodeFrame,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import { fitShadowToBounds } from '../../components/viewer/lights'
import { registerSunSweep, renderWithSceneMatrices } from '../scene-matrices'
import {
  readShadowCacheStats,
  requestShadowUpdate,
  resetShadowCacheStatsForTests,
} from '../shadow-cache'
import { withFrozenShadows } from './room-capture-shadows'
import {
  attachUltraCsm,
  supportsUltraCsm,
  ULTRA_CSM_LIGHT_MARGIN,
  ULTRA_CSM_WORLD_CASCADE,
  type UltraCsmShadowNode,
} from './ultra-csm'

beforeEach(resetShadowCacheStatsForTests)

const TO_SUN = new Vector3(0.45, 0.8, 0.4).normalize()

/** Runs a case once in each depth convention. */
function inBothDepths(name: string, run: (reversed: boolean) => void) {
  for (const reversed of [false, true]) test(`${name} (reversed=${reversed})`, () => run(reversed))
}

/** What r187 does to a camera before it draws with a reversed depth buffer. */
function setDepth(camera: Camera, reversed: boolean) {
  Object.assign(camera, { _reversedDepth: reversed })
  ;(camera as PerspectiveCamera).updateProjectionMatrix()
}

/** A sun fitted to `bounds` as lights.tsx does it, seen from `eye`. */
function sunScene(bounds: Box3, eye: Vector3, look = new Vector3(), reversed = false) {
  const scene = new Scene()
  const camera = new PerspectiveCamera(50, 16 / 9, 0.1, 2000)
  camera.coordinateSystem = WebGPUCoordinateSystem
  setDepth(camera, reversed)
  camera.position.copy(eye)
  camera.lookAt(look)
  camera.updateMatrixWorld()
  const sun = new DirectionalLight()
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  sun.shadow.mapSize.set(4096, 4096)
  scene.add(sun, sun.target)
  setDepth(sun.shadow.camera, reversed)
  fitShadowToBounds(sun, bounds, TO_SUN)
  const frame = new NodeFrame()
  frame.camera = camera
  frame.scene = scene
  return { scene, camera, sun, frame }
}

type Draw = { csm: UltraCsmShadowNode; frame: NodeFrame }
/** The cascades one beauty render redraws. Clears them as r187's shadow pass would. */
function drawn({ csm, frame }: Draw) {
  csm.updateBefore(frame)
  return csm.lights.flatMap(({ shadow }, i) => {
    const redraw = shadow.needsUpdate
    shadow.needsUpdate = false
    return redraw ? [i] : []
  })
}

function start(bounds: Box3, eye: Vector3, look?: Vector3, reversedDepthBuffer = false) {
  const setup = sunScene(bounds, eye, look, reversedDepthBuffer)
  const { node: csm, detach } = attachUltraCsm(setup.sun, setup.camera)
  csm._init({
    camera: setup.camera,
    renderer: { coordinateSystem: WebGPUCoordinateSystem, reversedDepthBuffer },
  })
  for (const { shadow } of csm.lights) setDepth(shadow.camera, reversedDepthBuffer)
  const sync = (geometryRevision = 1) =>
    csm.syncInputs({
      geometryRevision,
      shadowSignature: '',
      sunDirection: TO_SUN,
      shadowRadius: 2,
      bounds,
    })
  sync()
  return { ...setup, csm, detach, sync }
}

const inMap = (csm: UltraCsmShadowNode, cascade: number, point: Vector3) => {
  const light = csm.lights[cascade]!
  light.shadow.updateMatrices(light)
  const { x, y, z } = point.clone().applyMatrix4(light.shadow.matrix)
  return x >= 0 && x <= 1 && y >= 0 && y <= 1 && z >= 0 && z <= 1
}

const house = () => new Box3(new Vector3(-8, 0, -8), new Vector3(8, 9, 8))

inBothDepths(
  'a 321 m tower behind the eye stays inside the depth of the near cascades',
  (reversed) => {
    const tower = new Box3(new Vector3(-30, 0, -30), new Vector3(30, 321, 30))
    // On the shaded side of the tower: its top is far behind the eye, towards the sun.
    const eye = TO_SUN.clone().setY(0).setLength(-60).setY(3)
    const { csm, detach, frame } = start(
      tower,
      eye,
      eye.clone().multiplyScalar(2).setY(0),
      reversed,
    )
    expect(drawn({ csm, frame })).toEqual([0, 1, 2])
    expect(csm.lightMargin).toBeGreaterThanOrEqual(380)
    expect(ULTRA_CSM_LIGHT_MARGIN).toBeGreaterThanOrEqual(380)
    for (const cascade of [0, 1]) {
      const { camera } = csm.lights[cascade]!.shadow
      const light = csm.lights[cascade]!
      light.shadow.updateMatrices(light)
      // Any roof point lies between the light and the receivers, never behind the light.
      for (const x of [-30, 30]) {
        for (const z of [-30, 30]) {
          const depth = -new Vector3(x, 321, z).applyMatrix4(camera.matrixWorldInverse).z
          expect(depth).toBeGreaterThan(camera.near)
          expect(depth).toBeLessThan(camera.far)
          // A receiver under that point is farther from the sun, on the side the comparison expects.
          const roof = new Vector3(x, 321, z).applyMatrix4(light.shadow.matrix).z
          const below = new Vector3(x, 0, z).applyMatrix4(light.shadow.matrix).z
          expect(reversed ? roof - below : below - roof).toBeGreaterThan(0)
        }
      }
    }
    detach()
  },
)

inBothDepths(
  'the light margin follows a taller scene, and the bias stays the same in metres',
  (reversed) => {
    const eye = TO_SUN.clone().setY(0).setLength(-60).setY(3)
    const biasMetres = (height: number) => {
      const bounds = new Box3(new Vector3(-30, 0, -30), new Vector3(30, height, 30))
      const { csm, detach, frame } = start(bounds, eye, undefined, reversed)
      drawn({ csm, frame })
      const { camera, bias } = csm.lights[0]!.shadow
      const result = { margin: csm.lightMargin, metres: bias * (camera.far - camera.near) }
      detach()
      return result
    }
    const low = biasMetres(9)
    const high = biasMetres(830)
    expect(low.margin).toBe(ULTRA_CSM_LIGHT_MARGIN)
    expect(high.margin).toBeGreaterThan(ULTRA_CSM_LIGHT_MARGIN)
    expect(high.metres).toBeCloseTo(low.metres, 9)
    expect(low.metres).toBeCloseTo(-0.1, 9)
  },
)

inBothDepths(
  'the last cascade is the fitted map of the building, wherever the eye is',
  (reversed) => {
    for (const distance of [40, 80, 120, 200]) {
      const bounds = house()
      const eye = new Vector3(0, distance * 0.35, distance)
      const { csm, sun, frame, detach } = start(bounds, eye, undefined, reversed)
      drawn({ csm, frame })
      const world = csm.lights[ULTRA_CSM_WORLD_CASCADE]!
      expect(world.position).toEqual(sun.position)
      expect(world.shadow.mapSize).toEqual(sun.shadow.mapSize)
      expect(world.shadow.camera.projectionMatrix).toEqual(sun.shadow.camera.projectionMatrix)
      for (const room of [new Vector3(0, 1.5, 0), new Vector3(-7, 8, 7), new Vector3(7, 0.1, -7)])
        expect(inMap(csm, ULTRA_CSM_WORLD_CASCADE, room)).toBe(true)
      detach()
    }
  },
)

inBothDepths(
  'camera motion never redraws the world cascade, and nothing redraws at rest',
  (reversed) => {
    const bounds = house()
    const eye = new Vector3(0, 12, 40)
    const { csm, camera, sun, frame, sync, detach } = start(bounds, eye, undefined, reversed)
    expect(csm.needsRender()).toBe(true)
    expect(drawn({ csm, frame })).toEqual([0, 1, 2])
    const { renders } = readShadowCacheStats()
    for (let i = 0; i < 30; i++) {
      // lights.tsx refits the sun on every frame.
      fitShadowToBounds(sun, bounds, TO_SUN)
      sync()
      expect(csm.needsRender()).toBe(false)
      expect(drawn({ csm, frame })).toEqual([])
    }
    expect(readShadowCacheStats().renders).toBe(renders)
    expect(csm.remainingJitterFrames).toBe(0)

    camera.position.x += 1
    camera.updateMatrixWorld()
    expect(csm.needsRender()).toBe(true)
    expect(drawn({ csm, frame })).toEqual([0])
    camera.position.x += 25
    camera.updateMatrixWorld()
    expect(drawn({ csm, frame })).toEqual([0, 1])

    sync(2)
    expect(drawn({ csm, frame })).toEqual([0, 1, 2])
    requestShadowUpdate('geometry')
    expect(csm.needsRender()).toBe(true)
    expect(drawn({ csm, frame })).toEqual([0, 1, 2])
    expect(csm.needsRender(true)).toBe(true)
    expect(drawn({ csm, frame })).toEqual([0, 1, 2])
    fitShadowToBounds(sun, bounds.expandByScalar(4), TO_SUN)
    expect(drawn({ csm, frame })).toEqual([2])
    expect(csm.needsRender()).toBe(false)
    detach()
  },
)

test('a precompile or another camera leaves a stale cascade for the next beauty render', () => {
  const { csm, frame, camera, detach } = start(house(), new Vector3(0, 12, 40))
  frame.renderer = { _precompilationState: {} } as unknown as WebGPURenderer
  for (const light of csm.lights) light.shadow.needsUpdate = false
  expect(drawn({ csm, frame })).toEqual([])
  frame.renderer = { _precompilationState: null } as unknown as WebGPURenderer
  frame.camera = new PerspectiveCamera()
  expect(drawn({ csm, frame })).toEqual([])
  expect(csm.needsRender()).toBe(true)
  frame.camera = camera
  expect(drawn({ csm, frame })).toEqual([0, 1, 2])
  detach()
})

function compiler(sun: DirectionalLight, scene: Scene, camera: PerspectiveCamera) {
  const renderer = new WebGPURenderer({
    canvas: { width: 32, height: 24, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  renderer.shadowMap.enabled = true
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const material = new MeshStandardNodeMaterial()
  const mesh = new Mesh(new BoxGeometry(), material)
  mesh.receiveShadow = true
  scene.add(mesh)
  const lightsNode = new LightsNode()
  return () => {
    lightsNode.setLights([sun])
    const builder = new WGSLNodeBuilder(mesh, renderer) as WGSLNodeBuilder & {
      build(): void
      fragmentShader: string
      updateNodes: (Node & { name?: string; value?: unknown })[]
      updateBeforeNodes: Node[]
    }
    Object.assign(builder, { scene, camera, lightsNode })
    builder.build()
    return builder
  }
}

test('replacing the cascades of a live sun compiles the new node and drops the old one', () => {
  const { scene, sun, camera, frame } = sunScene(house(), new Vector3(0, 12, 40))
  const compile = compiler(sun, scene, camera)
  const first = attachUltraCsm(sun, camera)
  expect(compile().updateBeforeNodes).toContain(first.node)
  expect(first.node.lights).toHaveLength(3)
  const children = [...scene.children]

  first.detach()
  expect(sun.shadow).toHaveProperty('shadowNode', undefined)
  expect(first.node.lights).toHaveLength(0)
  // Without cascades the sun compiles its own map again.
  const plain = compile()
  expect(plain.updateBeforeNodes).not.toContain(first.node)
  expect(plain.fragmentShader).not.toContain('csmMainView')

  sun.dispatchEvent({ type: 'dispose' })
  const second = attachUltraCsm(sun, camera)
  const built = compile()
  expect(built.updateBeforeNodes).toContain(second.node)
  expect(built.updateBeforeNodes).not.toContain(first.node)
  expect(second.node.lights).toHaveLength(3)
  expect(() => second.node.updateBefore(frame)).not.toThrow()
  // Cascade lights are neither content nor topology of the scene.
  expect(scene.children).toEqual(children)
  second.detach()
})

test('only the main view fades between cascades. Probes and mirrors read the building map', () => {
  const { scene, sun, camera, frame } = sunScene(house(), new Vector3(0, 12, 40))
  const { detach } = attachUltraCsm(sun, camera)
  const { fragmentShader, updateNodes } = compiler(sun, scene, camera)()
  expect(fragmentShader).toContain('csmMainView')
  // One comparison map for each cascade, each sampled behind its own weight.
  expect(fragmentShader.match(/texture_depth_2d/g)).toHaveLength(3)
  const view = updateNodes.find((node) => node.name === 'csmMainView')!
  view.update(frame)
  expect(view.value).toBe(1)
  frame.camera = new PerspectiveCamera()
  view.update(frame)
  expect(view.value).toBe(0)
  detach()
})

test('orthographic views and WebGL keep the single directional shadow', () => {
  const webgpu = { backend: { isWebGPUBackend: true } }
  expect(supportsUltraCsm(new PerspectiveCamera(), webgpu)).toBe(true)
  expect(supportsUltraCsm(new OrthographicCamera(), webgpu)).toBe(false)
  expect(supportsUltraCsm(new PerspectiveCamera(), { backend: {} })).toBe(false)
  expect(supportsUltraCsm(new PerspectiveCamera(), undefined)).toBe(false)
})

test('eye-culled storeys cast into every cascade that camera motion redraws', () => {
  const { scene, sun, camera, csm, frame, detach } = start(house(), new Vector3(0, 12, 40))
  const level = new Group()
  const proxy = new Group()
  const storey = new Group()
  const slab = new Mesh(new BoxGeometry(4, 0.3, 4), new MeshStandardNodeMaterial())
  slab.castShadow = slab.receiveShadow = true
  proxy.userData.linkedLevelProxy = true
  scene.add(level.add(proxy.add(storey.add(slab))))
  const gates = new WeakMap<Object3D, (visible: boolean) => void>([
    [
      level,
      (show) => {
        storey.visible = show
      },
    ],
  ])
  const unregister = registerSunSweep(scene, sun, { isCulled: () => false }, gates)
  const pass = (view: unknown) =>
    [null, scene, view] as unknown as Parameters<typeof scene.onBeforeRender>
  /** Whether the hidden storey is back in each cascade's pass of one beauty render. */
  const casts = () =>
    renderWithSceneMatrices(scene, () => {
      const redrawn = drawn({ csm, frame })
      scene.onBeforeRender(...pass(camera))
      const seen = redrawn.map((i) => {
        const view = pass(csm.lights[i]!.shadow.camera)
        scene.onBeforeRender(...view)
        const { visible } = storey
        scene.onAfterRender(...view)
        expect(storey.visible).toBe(false)
        return visible
      })
      scene.onAfterRender(...pass(camera))
      return seen
    })
  try {
    storey.visible = false
    expect(casts()).toEqual([true, true, true])
    expect(casts()).toEqual([])
    camera.position.x += 25
    camera.updateMatrixWorld()
    expect(casts()).toEqual([true, true])
    expect(casts()).toEqual([])
    // The sun's own map is never drawn, so it must not stay pending.
    expect(sun.shadow.needsUpdate).toBe(false)
  } finally {
    unregister()
    detach()
  }
})

test('a probe capture cannot redraw a cascade', () => {
  const { scene, csm, detach } = start(house(), new Vector3(0, 12, 40))
  const { shadow } = csm.lights[ULTRA_CSM_WORLD_CASCADE]!
  shadow.needsUpdate = true
  withFrozenShadows(scene, () => {
    for (const light of csm.lights) {
      expect(light.shadow.needsUpdate).toBe(false)
      light.shadow.needsUpdate = false
    }
  })
  expect(shadow.needsUpdate).toBe(true)
  detach()
})

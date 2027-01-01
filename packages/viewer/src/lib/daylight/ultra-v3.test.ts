import { expect, spyOn, test } from 'bun:test'
import { type AnyNodeId, sceneRegistry, useInteractive, useScene } from '@pascal-app/core'
import {
  BoxGeometry,
  Color,
  CubeTexture,
  DirectionalLight,
  Mesh,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGPUCoordinateSystem,
} from 'three'
import { mrt, output, pmremTexture, vec4, velocity } from 'three/tsl'
import {
  MeshStandardNodeMaterial,
  type Node,
  NodeFrame,
  NodeMaterial,
  PassNode,
  QuadMesh,
  RenderTarget,
  RTTNode,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import useViewer from '../../store/use-viewer'
import { classifyGpuComputePass } from '../gpu-compute-timing'
import { scenePendingWork } from '../perf-pending-work'
import { readShadowCacheStats, resetShadowCacheStatsForTests } from '../shadow-cache'
import { daylightRooms } from './rooms'
import { ULTRA_SAMPLED_TEXTURES } from './sampler-budget'
import { contactShadowFilter, uShadowJitterPhase } from './shadow-pcss'
import {
  isStaticPresentationUltra,
  ULTRA_CSM_CASCADES,
  ULTRA_CSM_WORLD_CASCADE,
  ULTRA_JITTER_BURST_FRAMES,
  UltraCsmShadowNode,
} from './ultra-csm'
import { createHiZPyramid } from './ultra-hiz'
import { getSharedLtcTextures } from './ultra-ltc'
import { createPlanarMirrorMaterial } from './ultra-planar-mirror'
import { clipCenter, clipCenterFar } from './ultra-sdf-scene'
import { createSdfTrace } from './ultra-sdf-trace'
import { createPresentationTopology, createSdfVolume } from './ultra-sdf-volume'
import { createSvgfDenoiser, ULTRA_SVGF_CONVERGE_FRAMES } from './ultra-svgf'

function makeBuilder(renderer: WebGPURenderer, scene: Scene, camera: PerspectiveCamera) {
  return (node: Node, compute = false) => {
    const material = new NodeMaterial()
    material.fragmentNode = node
    const builder = new WGSLNodeBuilder(
      compute ? null! : new QuadMesh(material),
      renderer,
    ) as WGSLNodeBuilder & {
      build(): void
      fragmentShader: string
      computeShader: string
    }
    Object.assign(builder, { camera, scene, ...(compute ? { compute: node } : {}) })
    builder.build()
    material.dispose()
    return compute ? builder.computeShader : builder.fragmentShader
  }
}

test('Ultra uses the viewer context or an active walk/drone session, with an explicit editor opt-in', () => {
  const editor = {
    renderContext: 'editor',
    renderQuality: 'ultra',
    walkthroughMode: false,
  } as const
  const viewer = { ...editor, renderContext: 'viewer' } as const
  expect(isStaticPresentationUltra(viewer, '')).toBe(true)
  expect(isStaticPresentationUltra({ ...viewer, ultraSupported: false }, '')).toBe(false)
  expect(isStaticPresentationUltra(editor, '')).toBe(false)
  expect(isStaticPresentationUltra(editor, '?ultraEditor=0')).toBe(false)
  expect(isStaticPresentationUltra(editor, '?look=cinematic&ultraEditor=1')).toBe(true)
  for (const walkthroughMovement of ['walk', 'drone']) {
    const state = { ...editor, walkthroughMovement }
    expect(isStaticPresentationUltra(state, '')).toBe(false)
    expect(isStaticPresentationUltra({ ...state, walkthroughMode: true }, '')).toBe(true)
  }
  expect(isStaticPresentationUltra({ ...viewer, renderQuality: 'high' }, '?ultraEditor=1')).toBe(
    false,
  )
})

test('a registered model can finish loading without another registry revision', () => {
  const scene = new Scene()
  const topology = createPresentationTopology(scene)
  const { dirtyNodes } = useScene.getState()
  const id = 'item_ultraTest' as AnyNodeId
  sceneRegistry.nodes.set(id, scene)
  try {
    useScene.setState({ dirtyNodes: new Set([id]) })
    scene.userData.itemModelSettled = false
    for (let i = 0; i < 4; i++) expect(topology()).toBeNull()
    scene.userData.itemModelSettled = true
    expect(topology()).toBeNull()
    expect(topology()).toBe(1)
    expect(topology()).toBe(1)
  } finally {
    sceneRegistry.nodes.delete(id)
    useScene.setState({ dirtyNodes })
  }
})

test('presentation waits for hydration, keeps one SDF snapshot and refreshes only changed inputs', async () => {
  const camera = new PerspectiveCamera()
  const pass = new PassNode('color', new Scene(), camera)
  const { geometryRevision } = useViewer.getState()
  const { doors } = useInteractive.getState()
  const { hydrationId } = useScene.getState()
  const { lightingRevision, skyVersion } = daylightRooms
  const lampView = daylightRooms.lampView.value
  const key = { sunDirection: new Vector3(1, 1, 1), sunIntensity: 2, sunColor: new Color() }
  const volume = createSdfVolume(pass, key, {
    staticPresentation: true,
    createWorker: () => null,
    allowTestFallback: true,
  })
  const frame = new NodeFrame()
  const dispatches: string[] = []
  frame.renderer = {
    compute(k: unknown) {
      dispatches.push(classifyGpuComputePass(Array.isArray(k) ? k[0] : k))
    },
  } as unknown as WebGPURenderer
  frame.updateBeforeNode = () => {}
  function draw() {
    frame.frameId++
    volume.ready.updateBefore(frame)
    return dispatches.splice(0)
  }
  const window = {
    kind: 0,
    center: new Vector3(0, 1.5, -2),
    normal: new Vector3(0, 0, 1),
    width: 1.8,
    height: 1.4,
    gain: 1,
  } as (typeof daylightRooms.portals)[number]
  daylightRooms.portals.push(window)
  const radiance = spyOn(daylightRooms, 'readPortalRadiance').mockImplementation((_, out) => {
    out.setRGB(0.2, 0.3, 0.4)
    return true
  })
  const done = scenePendingWork.begin('ultra-test')
  try {
    expect(draw()).toEqual([])
    expect(draw()).toEqual([])
    expect(volume.producer.isBuilding()).toBe(false)
    done()
    expect(draw()).toEqual([])
    expect(draw()).toEqual([])
    expect(volume.producer.isBuilding()).toBe(true)
    await Promise.resolve()
    expect(draw()).toEqual(['bake', 'inject', 'prefilter'])
    const snapshot = volume.producer.getSnapshot()
    expect(snapshot).not.toBeNull()
    const first = volume.revision
    for (let i = 1; i <= 8; i++) {
      useViewer.setState({ geometryRevision: geometryRevision + i })
      expect(draw()).toEqual([])
      expect(volume.producer.isBuilding()).toBe(false)
    }
    expect(volume.revision).toBe(first)
    for (const change of [
      () => daylightRooms.lightingRevision++,
      () => daylightRooms.skyVersion++,
      () => useInteractive.setState({ doors: { ...doors } }),
      () => {
        camera.near *= 2
        camera.updateProjectionMatrix()
      },
    ]) {
      const revision = volume.revision
      change()
      expect(draw()).toEqual(['inject', 'prefilter'])
      expect(volume.revision).toBe(revision + 1)
      expect(draw()).toEqual([])
    }
    // Between sun and moon the key light is almost out, not the sky in the windows.
    const table = volume.portals.value.image as { data: Float32Array }
    const windows = () => [...table.data.slice(0, 12)]
    const lit = windows()
    expect(lit[10]).toBeCloseTo(0.4)
    key.sunIntensity = 0.01
    expect(draw()).toEqual(['inject', 'prefilter'])
    expect(windows()).toEqual(lit)
    // An easing lamp gain refreshes the radiance without discarding the denoiser's history.
    const { revision, lampRevision } = volume
    daylightRooms.lampView.value *= 0.9
    expect(draw()).toEqual(['inject', 'prefilter'])
    expect([volume.revision, volume.lampRevision]).toEqual([revision, lampRevision + 1])
    // Its tail is below what the radiance can show.
    daylightRooms.lampView.value *= 0.995
    expect(draw()).toEqual([])
    camera.position.x += 50
    camera.updateMatrixWorld()
    expect(draw()).toEqual(['bake', 'inject', 'prefilter'])
    expect(volume.producer.getSnapshot()).toBe(snapshot)
    useScene.setState({ hydrationId: {} })
    expect(draw()).toEqual([])
    expect(volume.ready.value).toBe(0)
    expect(volume.producer.getSnapshot()).toBeNull()
    expect(draw()).toEqual([])
    await Promise.resolve()
    expect(draw()).toEqual(['bake', 'inject', 'prefilter'])
    expect(volume.producer.getSnapshot()).not.toBe(snapshot)
  } finally {
    done()
    radiance.mockRestore()
    daylightRooms.portals.splice(daylightRooms.portals.indexOf(window), 1)
    volume.dispose()
    pass.dispose()
    useScene.setState({ hydrationId })
    useViewer.setState({ geometryRevision })
    useInteractive.setState({ doors })
    Object.assign(daylightRooms, { lightingRevision, skyVersion })
    daylightRooms.lampView.value = lampView
  }
})

test('UltraCsmShadowNode configures 3 cascades, keeps Shd=0 at rest, bounds jitter burst, and disposes cleanly', () => {
  resetShadowCacheStatsForTests()
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 16 / 9, 0.2, 1000)
  camera.position.set(56, 16, -134)
  camera.lookAt(4, 0, -117)
  camera.updateMatrixWorld()

  const sun = new DirectionalLight(0xffffff, 4)
  sun.position.set(80, 120, 40)
  sun.target.position.set(0, 0, 0)
  sun.shadow.autoUpdate = false
  ;(sun.shadow as any).filterNode = contactShadowFilter
  scene.add(sun, sun.target)

  const csm = new UltraCsmShadowNode(sun, camera)
  const fakeRenderer = { coordinateSystem: 2001, reversedDepthBuffer: false }
  csm._init({ camera, renderer: fakeRenderer })

  expect(csm.lights).toHaveLength(ULTRA_CSM_CASCADES)
  for (const l of csm.lights) {
    expect(l.shadow.autoUpdate).toBe(false)
    expect((l.shadow as any).filterNode).toBe(contactShadowFilter)
    expect(l.shadow.mapSize.x).toBe(2048)
  }

  csm.syncInputs({
    geometryRevision: 1,
    shadowSignature: 'sig-1',
    casterVersion: 1,
    sunDirection: new Vector3(0.5, 0.7, 0.5),
    shadowRadius: 2.4,
  })

  const frame = new NodeFrame()
  frame.camera = camera
  // First update renders all 3 cascades and starts bounded jitter burst.
  csm.updateBefore(frame)
  const afterInitRenders = readShadowCacheStats().renders
  expect(afterInitRenders).toBe(ULTRA_CSM_CASCADES)
  expect(csm.lights.every((l) => l.shadow.needsUpdate)).toBe(true)

  // Clear needsUpdate as WebGPURenderer would after shadow pass, then step stationary frames.
  for (const l of csm.lights) l.shadow.needsUpdate = false
  for (let i = 0; i < ULTRA_JITTER_BURST_FRAMES + 4; i++) {
    csm.updateBefore(frame)
    expect(csm.lights.every((l) => l.shadow.needsUpdate === false)).toBe(true)
  }
  // Zero extra shadow renders at rest & jitter phase frozen back to 0.
  expect(readShadowCacheStats().renders).toBe(afterInitRenders)
  expect(csm.remainingJitterFrames).toBe(0)
  expect(uShadowJitterPhase.value).toBe(0)

  // Virtual reflector camera must be ignored without dirtying cascades.
  const virtualCam = new PerspectiveCamera(60, 16 / 9, 0.2, 1000)
  virtualCam.position.set(0, -16, 0)
  virtualCam.updateMatrixWorld()
  frame.camera = virtualCam
  csm.updateBefore(frame)
  expect(readShadowCacheStats().renders).toBe(afterInitRenders)

  // Orthographic camera must skip updates safely without NaN.
  const ortho = new OrthographicCamera(-50, 50, 50, -50, -100, 100)
  csm.setMainCamera(ortho)
  frame.camera = ortho
  csm.updateBefore(frame)
  expect(readShadowCacheStats().renders).toBe(afterInitRenders)

  csm.dispose()
  expect(csm.lights).toHaveLength(0)
})

test('Ultra v3 compiles Hi-Z pyramid, Exact Heitz LTC + Sky PMREM trace, SVGF-lite, and respects Metal 16-sampler cap', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 32, height: 24, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const pass = new PassNode('color', scene, camera)
  pass.setMRT(mrt({ output, velocity, keyRG: vec4(0) }))

  const cube = Object.assign(new CubeTexture(), { isPMREMTexture: true })
  cube.mipmaps = [
    { width: 256, height: 256 },
    { width: 128, height: 128 },
  ] as CubeTexture[]

  const ltc = getSharedLtcTextures()
  expect(ltc.ltc1.image.width).toBe(64)
  expect(ltc.ltc2.image.width).toBe(64)

  const effect = createSdfTrace(
    pass,
    {
      sunDirection: new Vector3(1, 1, 1),
      sunIntensity: 2,
      sunColor: new Color(),
      reflectionRadiance: (dir: any) => pmremTexture(cube, dir, 0),
    },
    true,
    { reversedDepth: false, createWorker: () => null, allowTestFallback: true, enableSvgf: true },
  )

  const compile = makeBuilder(renderer, scene, camera)
  try {
    // Hi-Z compute kernels: r32float storage, 0 samplers, classified as 'trace'.
    expect(effect.hiz.kernels).toHaveLength(3)
    for (const k of effect.hiz.kernels) {
      expect(classifyGpuComputePass(k)).toBe('trace')
      const wgsl = compile(k, true)
      expect(wgsl).toContain('texture_storage_2d<r32float, write>')
      expect(wgsl.match(/:\s*sampler/g)).toBeNull()
    }

    // Trace shader: Hi-Z + Exact LTC + Sky PMREM, derivative-free, <= 16 samplers.
    const traceWgsl = compile(effect.output.node)
    expect(traceWgsl).toContain('hizContactReflection')
    expect(traceWgsl).toContain('evaluatePortalSpecularLtc')
    expect(traceWgsl).toContain('ltcEvaluateRect')
    expect(traceWgsl).not.toContain('textureSample(')
    const bindings = traceWgsl.split('\n').filter((l) => l.includes('@binding'))
    const samplers = bindings.filter((l) => l.includes(': sampler'))
    const textures = bindings.filter((l) => l.includes('texture_'))
    expect(samplers.length).toBeLessThanOrEqual(16)
    // More than WebGPU promises, which is why the tier is gated.
    expect(textures.length).toBeGreaterThan(16)
    expect(textures.length).toBeLessThanOrEqual(ULTRA_SAMPLED_TEXTURES)

    // SVGF-lite A-Trous + Resolve compile cleanly.
    expect(effect.svgf).not.toBeNull()
    const aTrousWgsl = compile(effect.svgf!.output.node)
    expect(aTrousWgsl).toContain('svgfATrous')
    const resolveWgsl = compile(vec4(effect.delta, 1))
    expect(resolveWgsl).toContain('ultraResolve')
  } finally {
    let released = 0
    effect.output.renderTarget!.addEventListener('dispose', () => released++)
    effect.dispose()
    effect.dispose()
    expect(released).toBe(1)
    pass.dispose()
  }
})

test('Cascade 1 focal anchor covers Burj exterior terrace targets without moving Cascade 0', () => {
  // 01-ext-day: eye=(56, 16, -134), target=(4, 0, -117)
  const eyeDay = new Vector3(56, 16, -134)
  const targetDay = new Vector3(4, 0, -117)
  const fwdDay = targetDay.clone().sub(eyeDay).normalize()
  const c0Day = clipCenter(eyeDay, undefined, fwdDay)
  const c1Day = clipCenterFar(eyeDay, undefined, fwdDay, false)
  // Cascade 0 stays near camera (< 3 m away), Cascade 1 reaches target within 24 m half-span.
  expect(c0Day.distanceTo(eyeDay)).toBeLessThan(3)
  expect(Math.abs(targetDay.x - c1Day.x)).toBeLessThan(20)
  expect(Math.abs(targetDay.z - c1Day.z)).toBeLessThan(20)
  expect(Math.abs(targetDay.y - c1Day.y)).toBeLessThan(14)

  // Indoors stays tightly anchored to the room.
  const eyeIn = new Vector3(-16.8, 194.65, -2.93)
  const fwdIn = new Vector3(-21.5, 193.13, 3.8).sub(eyeIn).normalize()
  const c1In = clipCenterFar(eyeIn, undefined, fwdIn, true)
  expect(c1In.distanceTo(eyeIn)).toBeLessThan(12)
})

test('createPlanarMirrorMaterial builds valid mirror shader and disposes cleanly', () => {
  const mesh = new Mesh(new BoxGeometry(1.2, 1.8, 0.04), new MeshStandardNodeMaterial())
  mesh.position.set(0, 1.5, -2)
  mesh.updateMatrixWorld(true)
  const attached = createPlanarMirrorMaterial({
    source: mesh.material as MeshStandardNodeMaterial,
    mesh,
  })
  expect(attached.material.userData.isPlanarMirror).toBe(true)
  expect(attached.material.userData.noRooms).toBe(true)
  expect(() => attached.dispose()).not.toThrow()
  mesh.geometry.dispose()
  ;(mesh.material as MeshStandardNodeMaterial).dispose()
})

test('CSM fits signed view distances, fade regions and shadow-camera bounds for either Z convention', () => {
  for (const reversed of [false, true]) {
    const camera = new PerspectiveCamera(65, 1.8, 2, 900)
    camera.coordinateSystem = WebGPUCoordinateSystem
    Object.assign(camera, { _reversedDepth: reversed })
    camera.updateProjectionMatrix()
    camera.position.set(13, 20, -7)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld()
    const scene = new Scene()
    const sun = new DirectionalLight()
    sun.position.set(40, 100, 20)
    scene.add(sun, sun.target)
    const csm = new UltraCsmShadowNode(sun, camera)
    csm._init({
      camera,
      renderer: { coordinateSystem: camera.coordinateSystem, reversedDepthBuffer: reversed },
    })
    const frame = new NodeFrame()
    frame.camera = camera
    csm.updateBefore(frame)
    expect(csm.mainFrustum!.vertices.near[0]!.z).toBeCloseTo(-2, 9)
    expect(csm.mainFrustum!.vertices.far[0]!.z).toBeCloseTo(-340, 8)
    const distances = [2, 42, 130, 340]
    let releases = 0
    for (const [i, light] of csm.lights.entries()) {
      const shadow = light.shadow!
      const range = csm._cascades[i]!
      expect(range.x).toBeCloseTo((distances[i]! - 2) / 338, 12)
      expect(range.y).toBeCloseTo((distances[i + 1]! - 2) / 338, 12)
      shadow.updateMatrices(light as DirectionalLight)
      // The last cascade is the sun's own fit. Only the others follow the eye.
      if (i === ULTRA_CSM_WORLD_CASCADE) {
        expect(light.position).toEqual(sun.position)
        expect(shadow.camera.projectionMatrix).toEqual(sun.shadow.camera.projectionMatrix)
      } else {
        const points = csm.frustums[i]!.vertices
        expect(-points.near[0]!.z).toBeLessThanOrEqual(distances[i]! + 1e-8)
        expect(-points.far[0]!.z).toBeGreaterThanOrEqual(distances[i + 1]! - 1e-8)
        for (const corner of [...points.near, ...points.far]) {
          const eye = corner
            .clone()
            .applyMatrix4(camera.matrixWorld)
            .applyMatrix4(shadow.camera.matrixWorldInverse)
          expect(-eye.z).toBeGreaterThan(shadow.camera.near)
          expect(-eye.z).toBeLessThan(shadow.camera.far)
          expect(Math.abs(eye.x)).toBeLessThan(shadow.camera.right)
          expect(Math.abs(eye.y)).toBeLessThan(shadow.camera.top)
        }
      }
      const target = new RenderTarget(4, 4)
      target.addEventListener('dispose', () => releases++)
      shadow.map = target
      csm._shadowNodes[i]!.shadowMap = target
    }
    camera.far = 35
    camera.updateProjectionMatrix()
    csm.updateBefore(frame)
    expect(csm._cascades.map((v) => Math.round(v.y * 33 + 2))).toEqual([13, 24, 35])
    csm.dispose()
    csm.dispose()
    expect(releases).toBe(3)
    expect(scene.children).toEqual([sun, sun.target])
  }
})

// With no renderer, reproduce Textures.updateRenderTarget's lazy depth allocation.
function resizePass(pass: PassNode, width: number, height: number) {
  pass.setSize(width, height)
  Object.assign(pass.getTexture('depth').image, { width, height })
}

test('Hi-Z dispatch covers the last odd texel and deduplicates per frame', () => {
  const pass = new PassNode('color', new Scene(), new PerspectiveCamera())
  const hiz = createHiZPyramid(pass, false)
  const frame = new NodeFrame()
  const dispatches: unknown[] = []
  frame.renderer = {
    compute: (k: { dispatchSize: number[] }) => dispatches.push(k.dispatchSize),
  } as unknown as WebGPURenderer
  frame.updateBeforeNode = () => {}
  try {
    resizePass(pass, 1600, 900)
    hiz.build(frame)
    hiz.build(frame)
    expect(hiz.textures.map((t) => [t.width, t.height])).toEqual([
      [800, 450],
      [400, 225],
      [200, 113],
    ])
    expect(dispatches).toEqual([
      [100, 57, 1],
      [50, 29, 1],
      [25, 15, 1],
    ])
    frame.frameId++
    resizePass(pass, 1601, 901)
    hiz.build(frame)
    expect(hiz.textures.map((t) => [t.width, t.height])).toEqual([
      [801, 451],
      [401, 226],
      [201, 113],
    ])
  } finally {
    hiz.dispose()
    pass.dispose()
  }
})

test('SVGF resets before tracing on sky, lighting, cut and full-resolution resize, then settles', () => {
  const camera = new PerspectiveCamera()
  const pass = new PassNode('color', new Scene(), camera)
  pass.setMRT(mrt({ output, velocity }))
  resizePass(pass, 12, 10)
  const trace = new RTTNode(vec4(1), 6, 5)
  const volume = { ready: vec4(1), revision: 0, lampRevision: 0 }
  const svgf = createSvgfDenoiser(pass, trace, undefined, volume)
  const frame = new NodeFrame()
  const renderer = new WebGPURenderer({
    canvas: { width: 12, height: 10, style: {} } as HTMLCanvasElement,
  })
  let passes = 0
  renderer.render = () => {
    passes++
  }
  frame.renderer = renderer
  let phase = -1
  frame.updateBeforeNode = (node) => {
    if (node === trace) phase = svgf.frameJitter.value
  }
  const { lightingRevision, skyVersion } = daylightRooms
  function step() {
    frame.frameId++
    svgf.output.updateBefore(frame)
    expect(phase).toBe(svgf.frameJitter.value)
    return svgf.resetHistory.value
  }
  try {
    expect(step()).toBe(1)
    const first = phase
    expect(first).toBeGreaterThan(0)
    expect(step()).toBe(0)
    expect(phase).not.toBe(first)
    for (const change of [
      () => daylightRooms.lightingRevision++,
      () => daylightRooms.skyVersion++,
      () => volume.revision++,
      () => {
        camera.near *= 2
        camera.updateProjectionMatrix()
      },
      () => camera.matrixWorld.makeTranslation(100, 0, 0),
      () => resizePass(pass, 11, 9),
    ]) {
      change()
      expect(step()).toBe(1)
      expect(phase).toBe(first)
      expect(step()).toBe(0)
    }
    for (let i = 0; i < ULTRA_SVGF_CONVERGE_FRAMES; i++) expect(step()).toBe(0)
    // Settled: no trace, no accumulation, no filter. The converged image stays.
    phase = -1
    passes = 0
    for (let i = 0; i < 8; i++) {
      frame.frameId++
      svgf.output.updateBefore(frame)
    }
    expect([phase, passes]).toEqual([-1, 0])
  } finally {
    Object.assign(daylightRooms, { lightingRevision, skyVersion })
    svgf.dispose()
    trace.dispose()
    pass.dispose()
  }
})

// The normal Bun suite needs no browser. Opt in on a machine with Chrome and hardware WebGPU.
if (process.env.PASCAL_ULTRA_GPU === '1') {
  test('r187 production WGSL numerical readbacks against analytical oracles', async () => {
    const { checkUltraGpu } = await import('./__tests__/check-ultra-gpu')
    await checkUltraGpu()
  }, 30000)
}

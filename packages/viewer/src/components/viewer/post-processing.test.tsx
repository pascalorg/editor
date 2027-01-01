import { expect, spyOn, test } from 'bun:test'
import { type RootState, useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import {
  BoxGeometry,
  Color,
  Mesh,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  type Sprite,
  Vector3,
} from 'three'
import Textures from 'three/src/renderers/common/Textures.js'
import {
  uniform,
  vec3,
  vec4,
  velocity,
  viewportDepthTexture,
  viewportSharedTexture,
  viewportTexture,
} from 'three/tsl'
import {
  NodeFrame,
  NodeMaterial,
  PassNode,
  QuadMesh,
  RenderPipeline,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import type { ViewerEngine } from '../../engine'
import { DynamicResolutionController } from '../../engine/dynamic-resolution'
import { daylightGradeRgb } from '../../lib/daylight/look'
import { lampFeeds } from '../../lib/daylight/room-scene'
import { daylightUniforms } from '../../lib/daylight/runtime'
import { daylightSunShafts } from '../../lib/daylight/sun-shafts'
import * as godrays from '../../lib/daylight/volumetric-godrays'
import useViewer from '../../store/use-viewer'
import { PooledLights } from '../../systems/item-light/pooled-lights'
import PostProcessingPasses, {
  getViewerSceneSnapshot,
  resolveScenePassMrtPlan,
  SceneTemporal,
  scenePassPlanKey,
} from './post-processing'
import { SceneAtmosphere } from './scene-atmosphere'
import { UltraPlanarMirrors } from './ultra-planar-mirrors'
import { ViewerEngineContext } from './viewer-island'

test('daylight rolls the exposed peak off once per pixel with one RGB gain and no samplers', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const material = new NodeMaterial()
  try {
    const input = uniform(new Vector3(4, 1, 0.2))
    material.fragmentNode = vec4(daylightGradeRgb(input, vec3(1)), 1)
    const builder = new WGSLNodeBuilder(new QuadMesh(material), renderer) as WGSLNodeBuilder & {
      build(): void
      fragmentShader: string
    }
    Object.assign(builder, { camera: new OrthographicCamera(), scene: new Scene() })
    builder.build()
    const shader = builder.fragmentShader
    expect(shader).not.toMatch(/: (sampler|texture_)/)
    expect(shader.match(/\bexp\(/g)).toHaveLength(1)
    const peak = shader.match(/let (\w+) = max\( .* \* render\.\w+ \), 0\.65 \);/)?.[1]
    expect(peak).toBeDefined()
    // The same clamped peak both starts the exponential and normalizes it.
    expect(shader).toContain(`exp( ( ( ${peak} - 0.65 )`)
    expect(shader).toContain(`+ 0.65 ) / ${peak} )`)
  } finally {
    material.dispose()
  }
})

function mockViewerEnvironment() {
  const globals = globalThis as Record<string, unknown>
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [name, value] of Object.entries({
    navigator: { gpu: {} },
    cancelAnimationFrame: globals.cancelAnimationFrame ?? (() => {}),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(name, Object.getOwnPropertyDescriptor(globals, name))
    Object.defineProperty(globals, name, { configurable: true, writable: true, value })
  }
  return () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globals, name, descriptor)
      else Reflect.deleteProperty(globals, name)
    }
  }
}

test('DRS scales the retained beauty pass under a native presentation quad and restores capture', async () => {
  const restore = mockViewerEnvironment()
  const drs = new DynamicResolutionController()
  drs.setDisplay(2, 2, 0)
  const phases = new Map<string, (dt: number) => void>()
  let scalesInternally: (() => boolean) | undefined
  const engine = {
    get dynamicResolution() {
      return drs.telemetry
    },
    get pixelRatio() {
      return drs.pixelRatio
    },
    viewRequest: { capture: false },
    onFrame(phase: string, callback: (dt: number) => void) {
      phases.set(phase, callback)
      return () => phases.delete(phase)
    },
    setRenderPass(callback: (() => void) | null, ownsScaling?: () => boolean) {
      scalesInternally = ownsScaling
      if (callback) phases.set('draw', callback)
      else phases.delete('draw')
    },
  }
  let state!: RootState
  function Observe() {
    state = useThree()
    return null
  }
  const pipelines = new Set<RenderPipeline>()
  const render = spyOn(RenderPipeline.prototype, 'render').mockImplementation(function (
    this: RenderPipeline,
  ) {
    pipelines.add(this)
  })
  let view: Awaited<ReturnType<typeof create>> | undefined
  try {
    view = await create(
      <ViewerEngineContext.Provider value={engine as unknown as ViewerEngine}>
        <Observe />
        <PostProcessingPasses />
      </ViewerEngineContext.Provider>,
      { width: 1280, height: 800, dpr: 2 },
    )
    const pass = getViewerSceneSnapshot()!.pass
    state.gl.setPixelRatio(2)
    const resize = spyOn(state.gl, 'setPixelRatio')
    const draw = (now: number) => {
      const current = drs.beginFrame(now, true, engine.viewRequest.capture)
      expect(scalesInternally?.()).toBe(true)
      state.camera.position.x += 0.01
      for (const phase of ['render', 'draw', 'post']) phases.get(phase)!(1 / 60)
      drs.recordDraw(now)
      drs.recordGpu(19)
      expect(getViewerSceneSnapshot()!.pass).toBe(pass)
      expect(state.gl.getPixelRatio()).toBe(2)
      expect(pass.getResolutionScale()).toBe(current / 2)
    }
    for (let i = 0; i < 100; i++) draw(4000 + i * 16)
    expect(pass.getResolutionScale()).toBe(0.75)
    engine.viewRequest.capture = true
    draw(5600)
    expect(pass.getResolutionScale()).toBe(1)
    engine.viewRequest.capture = false
    for (let i = 0; i < 60; i++) draw(5616 + i * 16)
    expect(pass.getResolutionScale()).toBeLessThan(1)
    expect(pipelines.size).toBe(1)
    await view.unmount()
    view = undefined
    expect(scalesInternally).toBeUndefined()
    expect(resize).not.toHaveBeenCalled()
    resize.mockRestore()
  } finally {
    await view?.unmount()
    render.mockRestore()
    restore()
  }
})

test('daylight uses one HDR lighting slot and fits the 32-byte attachment budget', () => {
  const base = { inkEnabled: false, temporalAA: true, bloomEnabled: true, diagnosticAov: null }
  const keys = new Set<string>()
  for (const daylightTier of ['high', 'ultra'] as const) {
    for (const aoTier of [daylightTier, null]) {
      const plan = resolveScenePassMrtPlan({ ...base, daylightTier, aoTier })
      const details = aoTier !== null || daylightTier === 'ultra'
      expect(plan.details).toBe(details ? daylightTier : undefined)
      expect(!!plan.sunContact).toBe(aoTier !== null)
      expect(plan.needsLightingMRT).toBe(daylightTier === 'high')
      expect(plan.needsNormalMRT).toBe(details)
      expect(plan.needsBloomMaskMRT).toBe(false)
      expect(plan.needsVelocityMRT).toBe(true)
      // WebGPU counts RGBA8 as eight bytes per sample, RG8 as two.
      const cost =
        8 +
        4 +
        8 * Number(plan.needsNormalMRT) +
        8 * Number(plan.needsLightingMRT) +
        8 * Number(plan.details === 'ultra') +
        2 * Number(!!plan.details) +
        2 * Number(!!plan.sunContact)
      expect(cost).toBeLessThanOrEqual(32)
      keys.add(
        scenePassPlanKey(plan, {
          singleSampled: true,
          ultraAO: aoTier === 'ultra',
          daylight: true,
        }),
      )
    }
  }
  expect(keys.size).toBe(4)
  for (const disabled of [
    { inkEnabled: true },
    { temporalAA: false },
    { diagnosticAov: 'albedo' },
    { bloomEnabled: false },
    { aoTier: 'medium' as const },
  ]) {
    expect(
      resolveScenePassMrtPlan({ ...base, daylightTier: 'ultra', aoTier: 'ultra', ...disabled })
        .details,
    ).toBeUndefined()
  }
})

test('fractional DRS jitters the cropped image without changing the lens or velocity projection', () => {
  const camera = new PerspectiveCamera(48, 1.6, 0.06, 2800)
  const pass = new PassNode('color', new Scene(), camera)
  const temporal = new SceneTemporal(
    pass.getTextureNode('output'),
    pass.getTextureNode('depth'),
    pass.getTextureNode('velocity'),
    camera,
  )
  const prior = velocity.projectionMatrix
  Object.assign(temporal, { _velocityNode: velocity })
  temporal.scale = 0.753
  try {
    for (const cropped of [false, true]) {
      if (cropped) camera.setViewOffset(2880, 1800, 680, 320, 1440, 900)
      const view = camera.view
      const lens = camera.projectionMatrix.clone()
      for (let i = 0; i < 32; i++) {
        temporal.setViewOffset(1440, 900)
        expect(camera.aspect).toBe(1.6)
        expect(camera.view?.enabled).toBe(true)
        expect(camera.view).not.toBe(view)
        expect(temporal.overlayView).toBe(view)
        expect(camera.projectionMatrix.elements[0]).toBeCloseTo(lens.elements[0]!, 12)
        expect(camera.projectionMatrix.elements[5]).toBeCloseTo(lens.elements[5]!, 12)
        expect(velocity.projectionMatrix?.equals(lens)).toBe(true)
        expect(
          Math.abs(camera.projectionMatrix.elements[8]! - lens.elements[8]!),
        ).toBeLessThanOrEqual(1 / 1084)
        expect(
          Math.abs(camera.projectionMatrix.elements[9]! - lens.elements[9]!),
        ).toBeLessThanOrEqual(1 / 677)
        temporal.clearViewOffset()
        expect(camera.view).toBe(view)
        expect(temporal.overlayView).toBeUndefined()
        expect(camera.projectionMatrix.equals(lens)).toBe(true)
        expect(velocity.projectionMatrix).toBeNull()
      }
    }
  } finally {
    temporal.clearViewOffset()
    velocity.setProjectionMatrix(prior)
    temporal.dispose()
    pass.dispose()
  }
})

test('Ultra shafts and the daylight grade share one depth binding in either depth convention', () => {
  for (const reversedDepthBuffer of [false, true]) {
    const renderer = new WebGPURenderer({
      canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
      reversedDepthBuffer,
    })
    renderer.hasFeature = () => false
    Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
    const camera = new PerspectiveCamera()
    const pass = new PassNode('color', new Scene(), camera)
    const material = new NodeMaterial()
    try {
      const sun = { sunDirection: new Vector3(0, 0, -1), elevation: 6, sunIntensity: 1 }
      const shafts = daylightSunShafts(
        pass.getTextureNode('output').rgb,
        pass.getTextureNode('depth'),
        camera,
        sun,
        uniform(1),
      )
      material.fragmentNode = vec4(daylightGradeRgb(shafts, vec3(1)), 1)
      const builder = new WGSLNodeBuilder(new QuadMesh(material), renderer) as WGSLNodeBuilder & {
        build(): void
        fragmentShader: string
      }
      Object.assign(builder, { camera: new OrthographicCamera(), scene: new Scene() })
      builder.build()
      const shader = builder.fragmentShader
      expect(shader.match(/: texture_depth_2d/g)).toHaveLength(1)
      expect(shader.match(/: texture_2d/g)).toHaveLength(1)
      expect(shader.match(/textureSample\(/g)).toHaveLength(1)
      expect(shader.match(/textureLoad\(/g)?.length).toBeGreaterThanOrEqual(8)
      expect(shader.match(/textureLoad\(/g)?.length).toBeLessThanOrEqual(11)
      expect(shader).toContain(reversedDepthBuffer ? '<= 0.0' : '>= 1.0')
      expect(shader.match(/\bexp\(/g)).toHaveLength(1)
    } finally {
      material.dispose()
      pass.dispose()
    }
  }
})

function daylightSource() {
  return {
    skyRadiance: () => vec3(1),
    reflectionRadiance: () => vec3(1),
    fogRadiance: () => vec3(1),
    environmentNode: vec3(1),
    sunDirection: new Vector3(0, 1, 0),
    sunColor: new Color(),
    sunIntensity: 2,
    moonDirection: new Vector3(0, -1, 0),
    moonColor: new Color(),
    moonIntensity: 0,
    skyColor: new Color(),
    groundColor: new Color(),
    hemisphereIntensity: 0,
    ambientIntensity: 0,
    exposure: 1,
    fogStart: 50,
    fogEnd: 100,
    whiteBalance: new Vector3(1, 1, 1),
  }
}

/** What the device of `renderer` has been given, once it is up. */
const setTextureLimit = (renderer: WebGPURenderer, maxSampledTexturesPerShaderStage: number) =>
  Object.assign(renderer.backend, { device: { limits: { maxSampledTexturesPerShaderStage } } })

test('water viewport copies follow the beauty target through resizes, mode changes and Ultra ↔ High', async () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 1600, height: 900, style: {} } as HTMLCanvasElement,
  })
  setTextureLimit(renderer, 32)
  // Keep the installed r187 texture manager, ownership listeners and byte accounting.
  // Only hardware allocation and the draw that encounters the pool material are simulated.
  const textures = new Textures(
    renderer,
    { createTexture() {}, destroyTexture() {} },
    renderer.info,
  )
  const frame = new NodeFrame()
  frame.renderer = renderer
  const update = frame.updateBeforeNode
  const color = viewportTexture()
  const depth = viewportDepthTexture()
  const shared = viewportSharedTexture()
  let sharedDisposals = 0
  const onSharedDispose = () => sharedDisposals++
  shared.getTextureForReference().addEventListener('dispose', onSharedDispose)
  renderer.copyFramebufferToTexture = (texture) => {
    if (texture !== shared.getTextureForReference()) textures.updateTexture(texture)
  }
  renderer.render = () => {
    if (renderer.getRenderTarget() !== getViewerSceneSnapshot()?.pass.renderTarget) return
    frame.renderId++
    for (const node of [color, depth, shared, color]) frame.updateBeforeNode(node)
  }
  const source = daylightSource()
  const previous = useViewer.getState()
  let view: Awaited<ReturnType<typeof create>> | undefined
  const restore = mockViewerEnvironment()
  try {
    useViewer.setState({
      renderQuality: 'ultra',
      renderContext: 'viewer',
      walkthroughMode: false,
      sceneAppearance: { ...previous.sceneAppearance, postprocessing: { ambientOcclusion: false } },
    })
    view = await create(
      <>
        <SceneAtmosphere source={source} />
        <PostProcessingPasses />
      </>,
      { gl: renderer, width: 1600, height: 900 },
    )
    const memory = renderer.info.memory
    function draw(width: number, height: number, full: boolean) {
      const pass = getViewerSceneSnapshot()!.pass
      expect(pass.getMRT()?.has('reflection')).toBe(full)
      renderer.setSize(width, height, false)
      frame.update()
      frame.updateBeforeNode(pass)
      expect(frame.updateBeforeNode).toBe(update)
      expect(memory.textures).toBe(2)
      expect(memory.texturesSize).toBe(width * height * 12)
    }
    const switchTo = async (state: Partial<typeof previous>) => {
      await act(async () => {
        useViewer.setState(state)
      })
      expect(memory.textures).toBe(0)
      expect(memory.texturesSize).toBe(0)
    }
    draw(1600, 900, true)
    draw(1280, 720, true)
    draw(1600, 900, true)
    for (let cycle = 0; cycle < 4; cycle++) {
      await switchTo({ renderQuality: 'high' })
      draw(1280, 720, false)
      await switchTo({ renderQuality: 'ultra' })
      draw(1600, 900, true)
    }
    await switchTo({ renderContext: 'editor' })
    draw(1600, 900, false)
    await switchTo({ walkthroughMode: true, walkthroughMovement: 'drone' })
    draw(1600, 900, true)
    await view.unmount()
    view = undefined
    expect(memory.textures).toBe(0)
    expect(memory.texturesSize).toBe(0)
    expect(sharedDisposals).toBe(0)
  } finally {
    await view?.unmount()
    shared.getTextureForReference().removeEventListener('dispose', onSharedDispose)
    textures.dispose()
    useViewer.setState(previous, true)
    restore()
  }
})

test('godrays join the picture on Ultra daylight alone: no other tier holds a pass of theirs', async () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  setTextureLimit(renderer, 32)
  renderer.render = () => {}
  const previous = useViewer.getState()
  const add = spyOn(godrays, 'volumetricGodrays')
  let view: Awaited<ReturnType<typeof create>> | undefined
  const restore = mockViewerEnvironment()
  try {
    for (const [renderQuality, textures] of [
      ['low', 32],
      ['medium', 32],
      ['high', 32],
      ['ultra', 32],
      // Whatever a host asks for: the passes of Ultra take more textures than this device binds.
      ['ultra', 16],
    ] as const) {
      setTextureLimit(renderer, textures)
      add.mockClear()
      useViewer.setState({ renderQuality, renderContext: 'viewer', walkthroughMode: false })
      view = await create(
        <>
          <SceneAtmosphere source={daylightSource()} />
          <PostProcessingPasses />
        </>,
        { gl: renderer, camera: new PerspectiveCamera() },
      )
      const added = add.mock.calls.filter(([{ color }], i) => add.mock.results[i]!.value !== color)
      const ultra = renderQuality === 'ultra' && textures === 32
      expect([renderQuality, textures, added.length > 0]).toEqual([renderQuality, textures, ultra])
      await view.unmount()
      view = undefined
    }
  } finally {
    await view?.unmount()
    add.mockRestore()
    useViewer.setState(previous, true)
    restore()
  }
})

test('presentation scans mirrors once after hydration and restores their materials on editor entry', async () => {
  const previous = useViewer.getState()
  const material = new MeshStandardMaterial()
  material.userData.isMirror = true
  const mesh = new Mesh(new BoxGeometry(1, 2, 0.02), material)
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  let view: Awaited<ReturnType<typeof create>> | undefined
  const restore = mockViewerEnvironment()
  try {
    useViewer.setState({ renderQuality: 'ultra', renderContext: 'viewer', walkthroughMode: false })
    view = await create(
      <>
        <primitive object={mesh} />
        <UltraPlanarMirrors />
      </>,
      { gl: renderer },
    )
    await view.advanceFrames(1, 0.016)
    expect(mesh.material).toBe(material)
    await view.advanceFrames(1, 0.016)
    const mirror = mesh.material
    expect(mirror.userData.isPlanarMirror).toBe(true)
    let releases = 0
    mirror.addEventListener('dispose', () => releases++)
    useViewer.setState({ geometryRevision: previous.geometryRevision + 1 })
    await view.advanceFrames(5, 0.016)
    expect(mesh.material).toBe(mirror)
    expect(releases).toBe(0)
    await act(async () => {
      useViewer.setState({ renderContext: 'editor' })
    })
    expect(mesh.material).toBe(material)
    expect(releases).toBe(1)
    await act(async () => {
      useViewer.setState({ walkthroughMode: true })
    })
    await view.advanceFrames(2, 0.016)
    expect(mesh.material.userData.isPlanarMirror).toBe(true)
    await view.unmount()
    view = undefined
    expect(mesh.material).toBe(material)
  } finally {
    await view?.unmount()
    mesh.geometry.dispose()
    material.dispose()
    useViewer.setState(previous, true)
    restore()
  }
})

test.each(['native', 'daylight'])(
  'Ultra night halos respect distance, capacity and ownership in %s pool',
  async (pool) => {
    const daylight = pool === 'daylight'
    const previous = useViewer.getState()
    const night = daylightUniforms.ultraNightGlow.value
    const feeds = lampFeeds.size
    const source = daylightSource()
    source.sunDirection.y = -1
    const lights = Array.from({ length: 1025 }, (_, i) => ({
      key: String(i),
      color: '#ffffff',
      distance: 5,
      glow: { size: 0.25 },
      getWorldPosition(out: Vector3) {
        out.set(0, 0, -200)
        return true
      },
    }))
    const camera = new PerspectiveCamera()
    let view: Awaited<ReturnType<typeof create>> | undefined
    const restore = mockViewerEnvironment()
    try {
      useViewer.setState({
        renderQuality: 'ultra',
        renderContext: 'editor',
        sceneAppearance: { ...previous.sceneAppearance, appearance: 'dark' },
      })
      daylightUniforms.ultraNightGlow.value = 1
      view = await create(
        <>
          {daylight && <SceneAtmosphere source={source} />}
          <PooledLights getLights={() => lights} intensity={() => 1} weight={() => 1} />
        </>,
        { camera },
      )
      await act(async () => {
        await view!.advanceFrames(1, 0.016)
      })
      await view.advanceFrames(1, 0.016)
      expect(lampFeeds.size).toBe(feeds + Number(daylight))
      const sprite = view.scene.findByType('Sprite').instance as Sprite
      expect(sprite.count).toBe(1024)
      const material = sprite.material
      const attributes = [
        material.positionNode.attribute,
        material.colorNode.attribute,
        material.scaleNode.attribute,
      ]
      const sizes = material.scaleNode.attribute
      expect(sizes.count).toBe(1024)
      expect(sizes.getX(1023)).toBeCloseTo(2.6)
      camera.position.z = -175
      await view.advanceFrames(1, 0.016)
      expect(sizes.getX(0)).toBeCloseTo(0.25)
      useViewer.setState({ renderQuality: 'high' })
      await view.advanceFrames(1, 0.016)
      expect(sprite.count).toBe(256)
      const releases = new Set()
      for (const resource of [...attributes, material]) {
        resource.addEventListener('dispose', () => releases.add(resource))
      }
      await view.unmount()
      view = undefined
      expect(releases.size).toBe(4)
      expect(lampFeeds.size).toBe(feeds)
    } finally {
      await view?.unmount()
      daylightUniforms.ultraNightGlow.value = night
      useViewer.setState(previous, true)
      restore()
    }
  },
)

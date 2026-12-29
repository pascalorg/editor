import { expect, spyOn, test } from 'bun:test'
import { type RootState, useThree } from '@react-three/fiber'
import { create } from '@react-three/test-renderer'
import { OrthographicCamera, PerspectiveCamera, Scene, Vector3 } from 'three'
import { uniform, vec3, vec4, velocity } from 'three/tsl'
import {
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
import PostProcessingPasses, { getViewerSceneSnapshot, SceneTemporal } from './post-processing'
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

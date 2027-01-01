import { describe, expect, jest, spyOn, test } from 'bun:test'
import { act, create } from '@react-three/test-renderer'
import { createElement, StrictMode } from 'react'
import { type Camera, Color, Mesh, MeshStandardMaterial, PerspectiveCamera } from 'three'
import BloomNode from 'three/addons/tsl/display/BloomNode.js'
import { color, vec4 } from 'three/tsl'
import { RenderPipeline, type RenderTarget, Scene } from 'three/webgpu'
import type { ViewerEngine } from '../../engine'
import { prepareVariant } from '../../lib/daylight/variant-registry'
import { GRID_LAYER, OVERLAY_LAYER, SCENE_LAYER } from '../../lib/layers'
import useViewer from '../../store/use-viewer'
import PostProcessingPasses, {
  getViewerSceneSnapshot,
  prepareSceneVariant,
  renderDirect,
  resolveScenePassMrtPlan,
  SceneBloom,
  SceneComposite,
} from './post-processing'
import { ViewerEngineContext } from './viewer-island'

// Oracle provenance: Three's renderers/common/Background.js update() inserts a
// background-node sky mesh with depthTest=false even when autoClear=false.
// A Color background can also force a clear. Neither belongs in an overlay-only
// pass. Observe the real renderDirect boundary; do not simulate Three's pixels.
type Observation = {
  kind: 'render' | 'clear-depth'
  scene: Scene
  camera: Camera
  mask: number
  autoClear: boolean
  background: Scene['background']
  backgroundNode: Scene['backgroundNode']
}

describe('direct rendering preserves the scene beneath overlays', () => {
  for (const autoClear of [true, false]) {
    for (const overlayEnabled of [true, false]) {
      for (const throwOnPass of [null, 1, 2] as const) {
        test(`autoClear=${autoClear}, initial overlay=${overlayEnabled}, ${
          throwOnPass === null ? 'success' : `render ${throwOnPass} throws`
        }`, () => {
          const scene = new Scene()
          const overlay = new Mesh()
          overlay.layers.set(OVERLAY_LAYER)
          scene.add(overlay)
          const background = new Color('#123456')
          const backgroundNode = color('#abcdef')
          scene.background = background
          scene.backgroundNode = backgroundNode
          const camera = new PerspectiveCamera()
          camera.layers.set(SCENE_LAYER)
          camera.layers.enable(GRID_LAYER)
          if (overlayEnabled) camera.layers.enable(OVERLAY_LAYER)
          const originalMask = camera.layers.mask
          const sceneMask = (1 << SCENE_LAYER) | (1 << GRID_LAYER)
          const overlayMask = 1 << OVERLAY_LAYER
          const observations: Observation[] = []
          const failure = new Error(`render ${throwOnPass} failed`)
          let rendered = 0
          const observe = (kind: Observation['kind'], target: Scene, view: Camera) => {
            observations.push({
              kind,
              scene: target,
              camera: view,
              mask: view.layers.mask,
              autoClear: renderer.autoClear,
              background: target.background,
              backgroundNode: target.backgroundNode,
            })
          }
          const renderer = {
            autoClear,
            render(target: Scene, view: Camera) {
              observe('render', target, view)
              rendered++
              if (rendered === throwOnPass) throw failure
            },
            clearDepth() {
              observe('clear-depth', scene, camera)
            },
          }

          let thrown: unknown
          try {
            renderDirect(renderer, scene, camera)
          } catch (error) {
            thrown = error
          }

          // Restoration and error identity are required on both render failures,
          // not just on the successful path.
          expect(thrown).toBe(throwOnPass === null ? undefined : failure)
          expect(camera.layers.mask).toBe(originalMask)
          expect(renderer.autoClear).toBe(autoClear)
          expect(scene.background).toBe(background)
          expect(scene.backgroundNode).toBe(backgroundNode)
          expect(observations.map(({ kind }) => kind)).toEqual(
            throwOnPass === 1 ? ['render'] : ['render', 'clear-depth', 'render'],
          )
          for (const observation of observations) {
            expect(observation.scene).toBe(scene)
            expect(observation.camera).toBe(camera)
          }

          const first = observations[0]!
          expect(first.mask).toBe(sceneMask)
          expect(first.autoClear).toBe(autoClear)
          expect(first.background).toBe(background)
          expect(first.backgroundNode).toBe(backgroundNode)
          if (throwOnPass !== 1) {
            const depthClear = observations[1]!
            expect(depthClear.autoClear).toBe(false)
            const overlay = observations[2]!
            expect(overlay.mask).toBe(overlayMask)
            expect(overlay.autoClear).toBe(false)
            expect(overlay.background).toBeNull()
            expect(overlay.backgroundNode).toBeNull()
          }
        })
      }
    }
  }
})

describe('resolveScenePassMrtPlan', () => {
  // WebGPU counts RGBA8 as eight bytes per sample, as much as RGBA16F, and RG16F as four.
  const bytesPerSample = (plan: ReturnType<typeof resolveScenePassMrtPlan>) =>
    8 + // output
    8 * Number(plan.needsAlbedoMRT) +
    8 * Number(plan.needsNormalMRT) +
    8 * Number(plan.needsLightingMRT) +
    8 * Number(plan.needsBloomMaskMRT) +
    4 * Number(plan.needsVelocityMRT)

  // High and Medium read the depth of the main pass: neither takes a normal attachment for its AO.
  test.each([
    ['high', true, { mediumBeauty: true, needsBloomMaskMRT: true }, 28],
    ['medium', false, { mediumBeauty: true, needsBloomMaskMRT: false }, 20],
    ['ultra', true, { mediumBeauty: false, needsBloomMaskMRT: false }, 20],
  ] as const)('%s daylight asks for lighting and velocity', (aoTier, bloomEnabled, own, bytes) => {
    const plan = resolveScenePassMrtPlan({
      inkEnabled: false,
      aoTier,
      temporalAA: true,
      bloomEnabled,
      diagnosticAov: null,
    })
    expect(plan).toEqual({
      ...own,
      needsNormalMRT: false,
      needsAlbedoMRT: false,
      needsLightingMRT: true,
      needsVelocityMRT: true,
      needsMRT: true,
    })
    expect(bytesPerSample(plan)).toBe(bytes)
  })

  test('ink keeps normals without a lighting mask when AO and bloom are off', () => {
    const plan = resolveScenePassMrtPlan({
      inkEnabled: true,
      aoTier: null,
      temporalAA: true,
      bloomEnabled: false,
      diagnosticAov: null,
    })
    expect(plan.needsNormalMRT).toBe(true)
    expect(plan.needsVelocityMRT).toBe(true)
    expect(plan.needsLightingMRT).toBe(false)
    expect(plan.needsBloomMaskMRT).toBe(false)
    expect(bytesPerSample(plan)).toBe(20)
  })

  test('every valid viewer mode stays within WebGPU 32-byte color attachment floor', () => {
    for (const aoTier of [null, 'medium', 'high', 'ultra'] as const) {
      for (const inkEnabled of [false, true]) {
        // Daylight bloom and monochrome ink are mutually exclusive in the pipeline.
        const bloomOptions = inkEnabled ? [false] : [false, true]
        for (const bloomEnabled of bloomOptions) {
          for (const diagnosticAov of [null, 'ao', 'albedo'] as const) {
            const temporalAA = diagnosticAov === null && aoTier !== null
            const plan = resolveScenePassMrtPlan({
              inkEnabled,
              aoTier,
              temporalAA,
              bloomEnabled,
              diagnosticAov,
            })
            expect(bytesPerSample(plan)).toBeLessThanOrEqual(32)
          }
        }
      }
    }
  })
})

test('the retained bloom graph constructs extraction and its blur chain just once', () => {
  const glow = new SceneBloom(vec4(1))
  const setup = spyOn(glow, 'highPassFn')
  try {
    const builder = { getSharedContext: () => ({}) } as never
    const output = glow.setup(builder)
    expect(output).toBeTruthy()
    expect(glow.setup(builder)).toBe(output)
    expect(setup).toHaveBeenCalledTimes(1)
  } finally {
    setup.mockRestore()
    glow.dispose()
  }
})

test('strict replay allocates one graph and retires its budgeted scene variant on unmount', async () => {
  const globals = globalThis as Record<string, unknown>
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries({
    navigator: { gpu: {} },
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globals, key))
    Object.defineProperty(globals, key, { value, writable: true, configurable: true })
  }
  const builds = spyOn(console, 'log').mockImplementation(() => {})
  const material = new MeshStandardMaterial()
  let view: Awaited<ReturnType<typeof create>> | undefined
  try {
    view = await create(createElement(StrictMode, null, createElement(PostProcessingPasses)))
    expect(
      builds.mock.calls.filter((call) => call[0] === '[viewer/post-processing] Building pipeline'),
    ).toHaveLength(1)
    const pass = getViewerSceneSnapshot()!.pass
    let requests = 0
    const renderer = {}
    const warm = () =>
      prepareSceneVariant(
        {
          prepareVariant: (key, compile, signal) =>
            prepareVariant(1, key, { renderer, compile }, signal),
        },
        { layout: 'position-normal', clip: 0, lights: 1 },
        {
          pass,
          material,
          compile: async () => {
            requests++
          },
        },
      )
    await Promise.all([warm(), warm()])
    material.color.set('orange')
    await warm()
    expect(requests).toBe(1)
    material.transparent = true
    await warm()
    expect(requests).toBe(2)
    await view.unmount()
    view = undefined
    expect(getViewerSceneSnapshot()).toBeNull()
    await expect(warm()).rejects.toThrow('retired')
  } finally {
    await view?.unmount()
    material.dispose()
    builds.mockRestore()
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globals, key, descriptor)
      else delete globals[key]
    }
  }
})

test('TRAA and display each bind the HDR texture without invalidating the same producer twice', () => {
  const composite = new SceneComposite(vec4(1), null, null, { depthBuffer: false })
  let producerContexts = 0
  const bind = () => {
    const fields: Record<string, unknown> = {}
    composite.setup({
      context: {},
      getNodeProperties: () => fields,
      getSharedContext: () => {
        producerContexts++
        return {}
      },
    } as never)
    return fields.uvNode
  }
  try {
    expect(bind()).toBeTruthy()
    expect(bind()).toBeTruthy()
    expect(producerContexts).toBe(1)
    expect(composite.renderTarget?.depthBuffer).toBe(false)
  } finally {
    composite.dispose()
  }
})

test('bloom skips unchanged mip sizes and respects both DPR and resolution scale changes', () => {
  const glow = new SceneBloom(vec4(1))
  glow.setup({ getSharedContext: () => ({}) } as never)
  const resize = spyOn(BloomNode.prototype, 'setSize')
  try {
    glow.setSize(1280, 800)
    glow.setSize(1280, 800)
    expect(resize).toHaveBeenCalledTimes(1)
    glow.setSize(2560, 1600)
    expect(resize).toHaveBeenCalledTimes(2)
    glow.setResolutionScale(0.25)
    glow.setSize(2560, 1600)
    expect(resize).toHaveBeenCalledTimes(3)
  } finally {
    resize.mockRestore()
    glow.dispose()
  }
})

test('Low disposes each FXAA target and resets the retry budget only after a frame succeeds', async () => {
  const previous = useViewer.getState()
  const gpu = Object.getOwnPropertyDescriptor(navigator, 'gpu')
  const phases = new Map<string, (delta: number) => void>()
  let draw: (() => void) | null = null
  const engine = {
    onFrame(phase: string, callback: (delta: number) => void) {
      phases.set(phase, callback)
      return () => phases.delete(phase)
    },
    setRenderPass(pass: (() => void) | null) {
      draw = pass
    },
  } as unknown as ViewerEngine
  const targets = new Set<RenderTarget>()
  let disposed = 0
  let fail = true
  const render = spyOn(RenderPipeline.prototype, 'render').mockImplementation(function (
    this: RenderPipeline,
  ) {
    const findTarget = (node: unknown, seen = new Set<unknown>()): RenderTarget | null => {
      if (!node || typeof node !== 'object' || seen.has(node)) return null
      seen.add(node)
      const maybe = node as {
        textureNode?: { renderTarget?: RenderTarget }
        renderTarget?: RenderTarget
      }
      if (maybe.textureNode?.renderTarget) return maybe.textureNode.renderTarget
      if (maybe.renderTarget && 'isRenderTarget' in maybe.renderTarget) return maybe.renderTarget
      for (const value of Object.values(node)) {
        const found = findTarget(value, seen)
        if (found) return found
      }
      return null
    }
    const target = findTarget(this.outputNode)
    if (target && !targets.has(target)) {
      targets.add(target)
      target.addEventListener('dispose', () => disposed++)
    }
    if (fail) throw new Error('injected frame failure')
  })
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  let root: Awaited<ReturnType<typeof create>> | undefined
  try {
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: {} })
    useViewer.setState({ renderQuality: 'low' })
    jest.useFakeTimers()
    root = await create(
      createElement(
        ViewerEngineContext.Provider,
        { value: engine },
        createElement(PostProcessingPasses, {}),
      ),
    )
    const frame = async () => {
      phases.get('render')!(0.016)
      draw!()
      phases.get('post')!(0.016)
      await act(async () => {
        jest.advanceTimersByTime(500)
      })
    }
    await frame()
    expect(disposed).toBe(1)
    fail = false
    await frame()
    expect(disposed).toBe(1)
    fail = true
    for (let i = 0; i < 4; i++) await frame()
    expect(render).toHaveBeenCalledTimes(6)
    expect(targets.size).toBe(5)
    expect(disposed).toBe(5)
    expect(
      errors.mock.calls.filter(([message]) => String(message).includes('Retries exhausted')),
    ).toHaveLength(1)
  } finally {
    await root?.unmount()
    jest.useRealTimers()
    render.mockRestore()
    errors.mockRestore()
    useViewer.setState(previous, true)
    if (gpu) Object.defineProperty(navigator, 'gpu', gpu)
    else Reflect.deleteProperty(navigator, 'gpu')
  }
})

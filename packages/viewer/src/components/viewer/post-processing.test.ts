import { describe, expect, jest, spyOn, test } from 'bun:test'
import { act, create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { type Camera, Color, PerspectiveCamera } from 'three'
import { color } from 'three/tsl'
import { RenderPipeline, type RenderTarget, Scene } from 'three/webgpu'
import type { ViewerEngine } from '../../engine'
import { GRID_LAYER, OVERLAY_LAYER, SCENE_LAYER } from '../../lib/layers'
import useViewer from '../../store/use-viewer'
import PostProcessingPasses, { renderDirect, resolveScenePassMrtPlan } from './post-processing'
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
  const bytesPerSample = (plan: ReturnType<typeof resolveScenePassMrtPlan>) =>
    8 + // output: rgba16float
    (plan.needsAlbedoMRT ? 4 : 0) + // diffuseColor: rgba8unorm
    (plan.needsNormalMRT ? 4 : 0) + // normal: rgba8unorm
    (plan.needsLightingMRT ? (plan.mediumBeauty ? 8 : 4) : 0) + // lighting: rgba16float or rgba8unorm
    (plan.needsBloomMaskMRT ? 4 : 0) + // bloomMask: rgba8unorm
    (plan.needsVelocityMRT ? 4 : 0) // velocity: rg16float

  test('High daylight reuses main depth for contact AO with RGBA8 bloomMask and <= 24 B/px MRT', () => {
    const plan = resolveScenePassMrtPlan({
      inkEnabled: false,
      aoTier: 'high',
      temporalAA: true,
      bloomEnabled: true,
      diagnosticAov: null,
    })
    expect(plan).toEqual({
      mediumBeauty: true,
      needsNormalMRT: false,
      needsAlbedoMRT: false,
      needsLightingMRT: true,
      needsBloomMaskMRT: true,
      needsVelocityMRT: true,
      needsMRT: true,
    })
    expect(bytesPerSample(plan)).toBe(24)
  })

  test('Ultra daylight keeps forward prepass AO (no mediumBeauty or bloomMask MRT)', () => {
    const plan = resolveScenePassMrtPlan({
      inkEnabled: false,
      aoTier: 'ultra',
      temporalAA: true,
      bloomEnabled: true,
      diagnosticAov: null,
    })
    expect(plan).toEqual({
      mediumBeauty: false,
      needsNormalMRT: false,
      needsAlbedoMRT: false,
      needsLightingMRT: true,
      needsBloomMaskMRT: false,
      needsVelocityMRT: true,
      needsMRT: true,
    })
    expect(bytesPerSample(plan)).toBe(16)
  })

  test('Medium daylight drops normal MRT when ink and diagnostics are off', () => {
    const plan = resolveScenePassMrtPlan({
      inkEnabled: false,
      aoTier: 'medium',
      temporalAA: true,
      bloomEnabled: false,
      diagnosticAov: null,
    })
    expect(plan.mediumBeauty).toBe(true)
    expect(plan.needsNormalMRT).toBe(false)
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
    const { textureNode } = this.outputNode as unknown as {
      textureNode: { renderTarget: RenderTarget }
    }
    const target = textureNode.renderTarget
    if (!targets.has(target)) {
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

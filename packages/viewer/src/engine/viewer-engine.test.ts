import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import {
  emitter,
  MaterialPresetPayloadSchema,
  SlabNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { SceneDocument } from '@pascal-app/core/document'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import {
  BoxGeometry,
  DefaultLoadingManager,
  Group,
  Mesh,
  MeshStandardMaterial,
  type PerspectiveCamera,
  Texture,
  TextureLoader,
} from 'three'
import { type BundleGroup, TimestampQuery, WebGPURenderer } from 'three/webgpu'
import { viewerRenderResources } from '../components/viewer/compiler-bridge'
import { PerfMonitor } from '../components/viewer/perf-monitor'
import { useDaylightRooms } from '../components/viewer/use-daylight-rooms'
import { ViewerEngineContext } from '../components/viewer/viewer-island'
import { daylightRooms } from '../lib/daylight/rooms'
import { FRAME_SETTLE_MS, holdViewerFrames, requestViewerFrame } from '../lib/frame-demand'
import { frameWorkBudget, frameWorkStartedAt } from '../lib/frame-work'
import { holdLiveFrame } from '../lib/live-frame-hold'
import {
  clearMaterialCache,
  createMaterialFromPreset,
  hasPendingTexturePrewarm,
} from '../lib/materials'
import { readShadowLedger } from '../lib/shadow-cache'
import { notifyNodeGeometryRebuilt } from '../systems/geometry/geometry-rebuild-notifications'
import {
  createViewerEngine,
  ENGINE_FRAME_PHASES,
  type EngineDeviceLossInfo,
  type EngineGpuDeviceLike,
  type EngineRendererCreateParams,
  ViewerEngine,
} from './index'

const fire = (target: EventTarget, type: string) => target.dispatchEvent(new Event(type))

const createCanvas = () =>
  Object.assign(new EventTarget(), { clientWidth: 800, clientHeight: 600, getContext: () => ({}) })
type Canvas = ReturnType<typeof createCanvas>

function createMockRenderer(
  canvas: Canvas,
  overrides: {
    init?: () => Promise<void>
    dispose?: () => Promise<void>
    onRender?: (scene: unknown, camera: unknown) => void
    backend?: Record<string, unknown>
  } = {},
) {
  const info = {
    autoReset: false,
    render: { drawCalls: 0, triangles: 0 },
    memory: { geometries: 3, textures: 2, total: 4096 },
    reset() {
      this.render.drawCalls = 0
      this.render.triangles = 0
    },
  }
  return {
    init: mock(overrides.init ?? (async () => {})),
    render: mock((scene: unknown, camera: unknown) => {
      info.render.drawCalls += 12
      info.render.triangles += 240
      overrides.onRender?.(scene, camera)
    }),
    setSize: mock((_w: number, _h: number, _style?: boolean) => {}),
    setPixelRatio: mock((_dpr: number) => {}),
    dispose: mock(overrides.dispose ?? (async () => {})),
    toneMapping: 0,
    toneMappingExposure: 1,
    shadowMap: { enabled: false, type: 0 },
    info,
    backend: overrides.backend as Record<string, unknown> | undefined,
    domElement: canvas as unknown as HTMLCanvasElement,
  }
}
type MockRenderer = ReturnType<typeof createMockRenderer>

let nowMs = 0
let nextRafId = 1
const rafQueue = new Map<number, FrameRequestCallback>()
const globals = globalThis as Record<string, unknown>
const savedGlobals: Record<string, unknown> = {}
let fakeWindow: EventTarget
let fakeDocument: EventTarget

function stubGlobal(name: string, value: unknown): void {
  if (!(name in savedGlobals)) savedGlobals[name] = globals[name]
  globals[name] = value
}

function advanceRaf(untilMs: number, stepMs = 20): void {
  while (nowMs < untilMs) {
    nowMs = Math.min(untilMs, nowMs + stepMs)
    const callbacks = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of callbacks) cb(nowMs)
  }
}
const settle = () => advanceRaf(nowMs + FRAME_SETTLE_MS + 100)
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const createControls = () => Object.assign(new EventTarget(), { _needsUpdate: false })

function losableDevice(extra: Partial<EngineGpuDeviceLike> = {}) {
  let lose!: (info: EngineDeviceLossInfo) => void
  const destroy = mock(() => {})
  const lost = new Promise<EngineDeviceLossInfo>((resolve) => (lose = resolve))
  const device: EngineGpuDeviceLike = { destroy, lost, ...extra }
  return { device, destroy, lose: (message: string) => lose({ reason: 'unknown', message }) }
}

const gpuFor = (device: unknown) => ({
  requestAdapter: async () => ({ requestDevice: async () => device }),
})

function baseOptions(canvas: Canvas, createRenderer: (p: EngineRendererCreateParams) => unknown) {
  return {
    canvas: canvas as unknown as HTMLCanvasElement,
    probeCanvas: { getContext: () => ({}) },
    createRenderer: createRenderer as (p: EngineRendererCreateParams) => WebGPURenderer,
    now: () => nowMs,
    bridgeGlobalDemand: false,
  }
}

async function webglEngine(options: Record<string, unknown> = {}, onRender?: () => void) {
  const canvas = createCanvas()
  const renderer = createMockRenderer(canvas, { onRender })
  const engine = await createViewerEngine({
    ...baseOptions(canvas, () => renderer),
    gpu: null,
    ...options,
  })
  engine.connectRenderResources(viewerRenderResources)
  return { engine, renderer, canvas }
}

beforeEach(() => {
  nowMs = 0
  rafQueue.clear()
  stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    rafQueue.set(nextRafId, cb)
    return nextRafId++
  })
  stubGlobal('cancelAnimationFrame', (id: number) => rafQueue.delete(id))
  fakeWindow = Object.assign(new EventTarget(), { devicePixelRatio: 2, location: { search: '' } })
  fakeDocument = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    createElement: createCanvas,
  })
  stubGlobal('window', fakeWindow)
  stubGlobal('document', fakeDocument)
})

afterEach(() => {
  for (const [name, value] of Object.entries(savedGlobals)) {
    if (value === undefined) delete globals[name]
    else globals[name] = value
    delete savedGlobals[name]
  }
})

describe('ViewerEngine frame loop', () => {
  test('bundle telemetry is a read-only snapshot on unsupported backends', async () => {
    const { engine } = await webglEngine({ externalLoop: true })
    try {
      engine.step()
      expect(engine.renderBundleStats).toEqual({
        groups: 0,
        bundledDraws: 0,
        replayedGroups: 0,
        skippedReason: 'unavailable',
      })
      expect(Reflect.set(engine, 'renderBundleStats', {})).toBe(false)
      expect(engine.renderBundleStats.groups).toBe(0)
    } finally {
      await engine.dispose()
    }
  })

  test('capture advertises the requested viewport and restores the live view on failure', async () => {
    const { engine } = await webglEngine({ externalLoop: true })
    engine.step()
    const live = engine.viewRequest
    try {
      await expect(
        engine.captureSnapshot({
          standardSize: { w: 640, h: 480 },
          pipeline: {
            applyEnvironment() {},
            dispose() {},
            async capture() {
              expect(engine.viewRequest).toMatchObject({
                capture: true,
                pass: 'capture',
                viewport: { width: 640, height: 480, dpr: 1 },
              })
              throw new Error('test capture failure')
            },
          },
        }),
      ).rejects.toThrow('test capture failure')
      expect(engine.viewRequest).toBe(live)
    } finally {
      await engine.dispose()
    }
  })

  test('one view and budget span every phase and a camera move changes both limits', async () => {
    const { engine } = await webglEngine({ externalLoop: true })
    const frames: number[][] = []
    engine.onFrame('pre', () => {
      const budget = engine.frameBudget!
      expect(frameWorkBudget(engine.scene)).toBe(budget)
      expect(frameWorkBudget(undefined)).toBeUndefined()
      frames.push([budget.remainingMs, budget.remainingBytes])
      expect(budget.tryStart('walls', 0, 256)).toBe(true)
    })
    engine.onFrame('compile', () => {
      expect(engine.frameBudget!.spentBytes).toBe(256)
      expect(engine.viewRequest!.epoch).toBe(engine.residency.epoch)
    })
    engine.step(0)
    const previous = engine.viewRequest!
    engine.camera.position.x += 1
    engine.step(16)
    expect(engine.frameBudget).toBeUndefined()
    expect(frameWorkBudget(engine.scene)).toBeUndefined()
    expect(engine.viewRequest!.moving).toBe(true)
    expect(previous.viewMatrix).not.toEqual(engine.viewRequest!.viewMatrix)
    expect(frames).toEqual([
      [4, 8 * 1024 ** 2],
      [2, 2 * 1024 ** 2],
    ])
    await engine.dispose()
  })

  test('variant preparation waits for a frame, shares the real pass and respects cancellation', async () => {
    const { engine, renderer } = await webglEngine({ externalLoop: true })
    const compile = mock(async () => {})
    const controller = new AbortController()
    const first = engine.prepareVariant('beauty', compile)
    const second = engine.prepareVariant('beauty', compile)
    const aborted = engine.prepareVariant('shadow', compile, controller.signal)
    await Promise.resolve()
    expect(compile).not.toHaveBeenCalled()
    controller.abort()
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
    engine.step()
    expect(await first).toEqual(await second)
    await engine.prepareVariant('beauty', compile)
    expect(compile).toHaveBeenCalledTimes(1)
    expect(Object.is(engine.renderer, renderer)).toBe(true)
    await engine.dispose()
  })

  test('step() runs the six phases in order around a single draw', async () => {
    const events: string[] = []
    const { engine } = await webglEngine({ externalLoop: true }, () => events.push('draw'))
    const dts: number[] = []
    for (const phase of ENGINE_FRAME_PHASES) {
      engine.onFrame(phase, (dt) => {
        events.push(phase)
        if (phase === 'pre') dts.push(dt)
      })
    }
    engine.step(1000)
    engine.step(1025)
    const frame = ['pre', 'update', 'build', 'compile', 'render', 'draw', 'post']
    expect(events).toEqual([...frame, ...frame])
    expect(dts).toEqual([0, expect.closeTo(0.025)])
    await engine.dispose()
  })

  test('on-demand mode settles to rest, and every wake source resumes it', async () => {
    const document = new SceneDocument()
    const controls = createControls()
    const { engine, renderer, canvas } = await webglEngine({
      bridgeGlobalDemand: true,
      document,
      controls,
      renderMode: 'on-demand',
      maxFps: 50,
    })
    settle()
    const drawnAtRest = renderer.render.mock.calls.length
    advanceRaf(nowMs + 10_000)
    expect(renderer.render.mock.calls.length).toBe(drawnAtRest)
    const wakes: [string, () => unknown][] = [
      ['pointer', () => fire(canvas, 'pointerdown')],
      ['key', () => fire(fakeWindow, 'keydown')],
      ['asset', () => DefaultLoadingManager.onLoad?.()],
      ['transient', () => document.transient.publish('tool', { overrides: {} })],
      ['global', () => requestViewerFrame('plugin')],
      ['camera', () => (controls._needsUpdate = true)],
    ]
    for (const [name, wake] of wakes) {
      wake()
      expect([name, rafQueue.size]).toEqual([name, 1])
      settle()
      expect([name, rafQueue.size]).toEqual([name, 0])
    }
    // Holds keep the loop running past the settle window until released.
    const holds: [() => void, () => void][] = [
      [() => {}, holdViewerFrames('walkthrough')],
      [() => fire(controls, 'transitionstart'), () => fire(controls, 'rest')],
    ]
    for (const [start, release] of holds) {
      start()
      advanceRaf(nowMs + 5000)
      expect(rafQueue.size).toBe(1)
      release()
      settle()
      expect(rafQueue.size).toBe(0)
    }
    // Waking after a long rest advances by one interval, not the whole rest.
    const dts: number[] = []
    engine.onFrame('pre', (dt) => dts.push(dt))
    nowMs += 60_000
    engine.requestFrame('after-long-rest')
    advanceRaf(nowMs + 20)
    expect(dts).toHaveLength(1)
    expect(dts[0]).toBeCloseTo(0.02)
    await engine.dispose()
    document.dispose()
  })

  test('daylight work runs on tasks while the on-demand loop rests, and wakes it to publish', async () => {
    const tasks: { callback: () => void; signal: AbortSignal; due: number }[] = []
    stubGlobal('scheduler', {
      postTask(callback: () => void, { signal, delay }: { signal: AbortSignal; delay: number }) {
        tasks.push({ callback, signal, due: nowMs + delay })
        return Promise.resolve()
      },
    })
    const clock = spyOn(performance, 'now').mockImplementation(() => nowMs)
    const advance = (until: number) => {
      while (nowMs < until) {
        advanceRaf(Math.min(until, nowMs + 20))
        const index = tasks.findIndex((task) => !task.signal.aborted && task.due <= nowMs)
        if (index >= 0) tasks.splice(index, 1)[0]!.callback()
      }
    }
    const previousScene = useScene.getState()
    sceneRegistry.nodes.set('slab_waiting', new Group())
    stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useScene.setState({
      nodes: { slab_waiting: SlabNode.parse({ id: 'slab_waiting', polygon: [] }) },
      dirtyNodes: new Set(['slab_waiting']),
    } as never)
    const demand = { bridgeGlobalDemand: true, renderMode: 'on-demand', maxFps: 50 }
    const { engine, renderer } = await webglEngine(demand)
    let allowCommit = false
    let committed = false
    const original = daylightRooms.prepare.bind(daylightRooms)
    const prepare = spyOn(daylightRooms, 'prepare').mockImplementation((input, options) => {
      const job = original(input, options)
      const { advance: step, commit } = job
      job.advance = () => allowCommit && step()
      job.commit = () => {
        commit()
        committed = true
      }
      return job
    })
    function Rooms() {
      useDaylightRooms()
      return null
    }
    // RTTR supplies its own GL mock when there is no DOM canvas factory.
    globals.document = undefined
    const mounted = await create(createElement(Rooms))
    globals.document = fakeDocument
    const state = (mounted.scene.instance as any).__r3f.root.getState()
    engine.onFrame('update', (dt) => {
      for (const subscriber of state.internal.subscribers) subscriber.ref.current(state, dt)
    })
    try {
      advance(1900)
      expect(prepare).not.toHaveBeenCalled()
      expect(engine.getFrameDemandState().resting).toBe(true)
      useScene.setState({ dirtyNodes: new Set() })
      notifyNodeGeometryRebuilt('slab_waiting')
      advance(3500)
      expect(engine.getFrameDemandState().resting).toBe(true)
      const draws = renderer.render.mock.calls.length
      advance(4000)
      expect(prepare).toHaveBeenCalledTimes(1)
      expect(committed).toBe(false)
      expect(renderer.render.mock.calls.length).toBe(draws)
      allowCommit = true
      advance(4060)
      expect(committed).toBe(true)
      advance(6000)
      expect(engine.getFrameDemandState().resting).toBe(true)
    } finally {
      clock.mockRestore()
      prepare.mockRestore()
      await mounted.unmount()
      await engine.dispose()
      useScene.setState(previousScene, true)
      sceneRegistry.nodes.delete('slab_waiting')
    }
  })

  test('a custom render pass replaces the direct draw: one render per frame', async () => {
    const { engine, renderer } = await webglEngine({ externalLoop: true })
    const customPass = mock(() => {})
    engine.setRenderPass(customPass)
    engine.step()
    expect(customPass).toHaveBeenCalledTimes(1)
    expect(renderer.render).not.toHaveBeenCalled()
    engine.setRenderPass(null)
    engine.step()
    expect(renderer.render).toHaveBeenCalledTimes(1)
    await engine.dispose()
  })

  test('re-entrant step() is ignored and a throwing callback releases the guard', async () => {
    const { engine, renderer } = await webglEngine({ externalLoop: true })
    const dts: number[] = []
    engine.onFrame('pre', (dt) => {
      dts.push(dt)
      if (dts.length === 1) engine.step(9999)
    })
    engine.step(1000)
    engine.step(1020)
    expect(renderer.render).toHaveBeenCalledTimes(2)
    expect(dts).toEqual([0, expect.closeTo(0.02)])
    const stopThrow = engine.onFrame('pre', () => {
      throw new Error('boom')
    })
    expect(() => engine.step(1040)).toThrow('boom')
    stopThrow()
    engine.step(1060)
    expect(renderer.render).toHaveBeenCalledTimes(3)
    await engine.dispose()
  })

  test('resize caps DPR by maxDpr and updates camera aspect and renderer size', async () => {
    const { engine, renderer } = await webglEngine({ maxDpr: 1.5, dpr: 3, externalLoop: true })
    expect(engine.pixelRatio).toBe(1.5)
    engine.resize(1000, 400, 2.5)
    expect(renderer.setPixelRatio).toHaveBeenLastCalledWith(1.5)
    expect(renderer.setSize).toHaveBeenLastCalledWith(1000, 400, false)
    expect((engine.camera as PerspectiveCamera).aspect).toBeCloseTo(2.5)
    engine.setMaxDpr(1)
    expect(renderer.setPixelRatio).toHaveBeenLastCalledWith(1)
    await engine.dispose()
  })
})

describe('ViewerEngine lifecycle and device failure', () => {
  test('falls back to WebGL when WebGPU init throws, reclaiming the device', async () => {
    const canvas = createCanvas()
    const params: EngineRendererCreateParams[] = []
    const destroy = mock(() => {})
    const failedDispose = mock(async () => {})
    const init = async () => {
      throw new Error('adapter init failed')
    }
    const fallback = await createViewerEngine({
      ...baseOptions(canvas, (p) => {
        params.push(p)
        return createMockRenderer(canvas, p.device ? { init, dispose: failedDispose } : {})
      }),
      gpu: gpuFor({ destroy, features: ['timestamp-query'] }),
    })
    expect(fallback.backend).toBe('webgl')
    expect(params.map((p) => p.trackTimestamp)).toEqual([true, false])
    expect(params.map((p) => Boolean(p.forceWebGL))).toEqual([false, true])
    expect(params.map((p) => p.reversedDepthBuffer)).toEqual([true, false])
    expect(failedDispose).toHaveBeenCalledTimes(1)
    expect(destroy).toHaveBeenCalledTimes(1)
    await fallback.dispose()
  })

  test('a hung WebGPU init falls back promptly and Three disposes it once init settles', async () => {
    const canvas = createCanvas()
    let finishHungInit: (() => void) | undefined
    const setRenderTarget = mock(() => {})
    const destroy = mock(() => {})
    const enginePromise = createViewerEngine({
      ...baseOptions(canvas, (p) => {
        if (!p.device) return createMockRenderer(canvas)
        // Three's real dispose() awaits this.init() while _initPromise is pending.
        const hung = Object.assign(createMockRenderer(canvas), {
          _initPromise: null as Promise<void> | null,
          _initialized: false,
          setRenderTarget,
        })
        hung.init = mock(() => {
          hung._initPromise ??= new Promise<void>((resolve) => (finishHungInit = resolve))
          return hung._initPromise
        })
        hung.dispose = mock(() => WebGPURenderer.prototype.dispose.call(hung as never))
        return hung
      }),
      gpu: gpuFor({ destroy }),
      webgpuTimeoutMs: 15,
    })
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 250))
    const engine = (await Promise.race([enginePromise, timeout])) as ViewerEngine
    expect(engine).not.toBeNull()
    expect(engine.backend).toBe('webgl')
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(setRenderTarget).not.toHaveBeenCalled()
    finishHungInit?.()
    await flush()
    expect(setRenderTarget).toHaveBeenCalled()
    await engine.dispose()
  })

  test('losing a WebGL2 context stops frames and reports loss once, even across pause changes', async () => {
    const onDeviceLost = mock(() => {})
    const { engine, renderer, canvas } = await webglEngine({
      onDeviceLost,
      renderMode: 'continuous',
    })
    advanceRaf(50)
    const draws = renderer.render.mock.calls.length
    expect(draws).toBeGreaterThan(0)
    fire(canvas, 'webglcontextlost')
    fire(canvas, 'webglcontextlost')
    expect(engine.isDeviceLost).toBe(true)
    expect(onDeviceLost).toHaveBeenCalledTimes(1)
    expect(onDeviceLost).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'webglcontextlost' }),
    )
    engine.setPaused(true)
    engine.setPaused(false)
    engine.step()
    advanceRaf(150)
    expect(rafQueue.size).toBe(0)
    expect(renderer.render.mock.calls.length).toBe(draws)
    await engine.dispose()
    const replacement = await webglEngine({ onDeviceLost })
    await replacement.engine.dispose()
    fire(replacement.canvas, 'webglcontextlost')
    expect(onDeviceLost).toHaveBeenCalledTimes(1)
  })

  test('losing the active device stops drawing; losing the unused requested one does not', async () => {
    const canvas = createCanvas()
    const requested = losableDevice()
    const active = losableDevice()
    const onDeviceLost = mock(() => {})
    const renderer = createMockRenderer(canvas, {
      backend: { isWebGPUBackend: true, device: active.device },
    })
    const engine = await createViewerEngine({
      ...baseOptions(canvas, () => renderer),
      backend: 'webgpu',
      gpu: gpuFor(requested.device),
      renderMode: 'continuous',
      onDeviceLost,
    })
    expect(requested.destroy).toHaveBeenCalledTimes(1)
    requested.lose('unused device')
    await flush()
    expect(engine.isDeviceLost).toBe(false)
    active.lose('gpu reset')
    await flush()
    expect(engine.isDeviceLost).toBe(true)
    expect(onDeviceLost).toHaveBeenCalledWith({ reason: 'unknown', message: 'gpu reset' })
    expect(rafQueue.size).toBe(0)
    const draws = renderer.render.mock.calls.length
    engine.step()
    expect(renderer.render.mock.calls.length).toBe(draws)
    await engine.dispose()
  })

  test('dispose is idempotent, releases renderer, device and controls, and stops scheduling', async () => {
    const canvas = createCanvas()
    const controls = createControls()
    const removeEventListener = mock(() => {})
    const owned = losableDevice({ addEventListener: () => {}, removeEventListener })
    owned.destroy.mockImplementation(() => owned.lose('disposed'))
    const onDeviceLost = mock(() => {})
    const renderer = createMockRenderer(canvas, { backend: { device: owned.device } })
    const engine = await createViewerEngine({
      ...baseOptions(canvas, () => renderer),
      gpu: gpuFor(owned.device),
      controls,
      renderMode: 'on-demand',
      onDeviceLost,
    })
    expect(engine.backend).toBe('webgpu')
    await Promise.all([engine.dispose(), engine.dispose()])
    await flush()
    expect(rafQueue.size).toBe(0)
    expect(renderer.dispose).toHaveBeenCalledTimes(1)
    expect(owned.destroy).toHaveBeenCalledTimes(1)
    expect(removeEventListener).toHaveBeenCalledTimes(1)
    expect(onDeviceLost).not.toHaveBeenCalled()
    expect(Object.getOwnPropertyDescriptor(controls, '_needsUpdate')?.get).toBeUndefined()
    fire(canvas, 'pointerdown')
    engine.requestFrame('after-dispose')
    engine.step()
    expect(rafQueue.size).toBe(0)
    expect(renderer.render).not.toHaveBeenCalled()
  })

  test('dispose during in-flight async init releases renderer and device once init settles', async () => {
    const canvas = createCanvas()
    let finishInit: (() => void) | undefined
    const destroy = mock(() => {})
    const renderer = createMockRenderer(canvas, {
      init: () => new Promise<void>((resolve) => (finishInit = resolve)),
    })
    const engine = new ViewerEngine({
      ...baseOptions(canvas, () => renderer),
      gpu: gpuFor({ destroy }),
    })
    await flush()
    const disposing = engine.dispose()
    finishInit?.()
    await disposing
    expect(rafQueue.size).toBe(0)
    expect(renderer.dispose).toHaveBeenCalledTimes(1)
    expect(destroy).toHaveBeenCalledTimes(1)
  })
})

describe('ViewerEngine perf counters', () => {
  async function timestampEngine(
    backend: Record<string, unknown>,
    extra: Record<string, unknown>,
    onRender?: (scene: unknown, camera: unknown) => void,
  ) {
    const canvas = createCanvas()
    const device = backend.device
    const renderer = createMockRenderer(canvas, {
      onRender,
      backend: { isWebGPUBackend: true, trackTimestamp: true, ...backend },
    })
    Object.assign(renderer, extra)
    return createViewerEngine({
      ...baseOptions(canvas, () => renderer),
      gpu: gpuFor(device),
      trackTimestamp: true,
      externalLoop: true,
    })
  }

  test('resolved GPU pressure scales fast moving frames independently of CPU pacing', async () => {
    const engine = await timestampEngine(
      { device: { destroy() {} } },
      { resolveTimestampsAsync: async () => 21 },
    )
    try {
      nowMs = 4000
      for (let i = 0; i < 18; i++) {
        nowMs += 16
        engine.camera.position.x++
        engine.step(nowMs)
        await flush()
      }
      expect(engine.dynamicResolution.active).toBe(true)
      expect(engine.dynamicResolution.stepCount).toBe(1)
      expect(engine.pixelRatio).toBeLessThan(1.5)
    } finally {
      await engine.dispose()
    }
  })

  test('records GPU, queue and per-pass timings and keeps them across a window flush', async () => {
    let finishQueue: (() => void) | undefined
    let finishResolve: ((ms: number) => void) | undefined
    const timestamps = new Map<string, number>()
    const onSubmittedWorkDone = () => new Promise<void>((resolve) => (finishQueue = resolve))
    const device = { destroy: () => {}, queue: { onSubmittedWorkDone } }
    const inspector = { beginRender: (..._args: unknown[]) => {} }
    const resolveTimestampsAsync = mock(
      (_type: string) => new Promise<number>((resolve) => (finishResolve = resolve)),
    )
    const engine = await timestampEngine(
      { device, timestampQueryPool: { render: { timestamps } } },
      { inspector, resolveTimestampsAsync },
      (scene, camera) => {
        inspector.beginRender('r:1:scene:f1', scene, camera, null)
        inspector.beginRender('r:2:shadow:f1', scene, camera, { texture: { name: 'ShadowMap' } })
        timestamps.set('r:1:scene:f1', 2.5)
        timestamps.set('r:2:shadow:f1', 1.25)
      },
    )
    nowMs = 100
    engine.step(100)
    expect(resolveTimestampsAsync).toHaveBeenCalledWith(TimestampQuery.RENDER)
    nowMs = 104
    finishQueue?.()
    finishResolve?.(3.75)
    await flush()
    for (const flushAt of [null, 700]) {
      if (flushAt) {
        nowMs = flushAt
        engine.step(flushAt)
      }
      const c = engine.getPerfCounters()
      expect(c.gpuMs).toBeCloseTo(3.75)
      expect(c.queueMs).toBeCloseTo(4)
      expect(c.tracks.find((t) => t.name === 'gpu-scene')?.totalMs).toBeCloseTo(2.5)
      expect(c.tracks.find((t) => t.name === 'gpu-shadow')?.totalMs).toBeCloseTo(1.25)
    }
    await engine.dispose()
  })

  test('one GPU sample per timestamp resolve; a rejected resolve does not block later ones', async () => {
    let pending: Promise<number> | null = null
    let finish: ((ms: number) => void) | undefined
    let fail: ((err: Error) => void) | undefined
    // Mirrors Three's pool: calls during an in-flight resolve share its promise.
    const resolveTimestampsAsync = async () => {
      pending ??= new Promise<number>((resolve, reject) => {
        finish = resolve
        fail = reject
      }).finally(() => {
        pending = null
      })
      return pending
    }
    const engine = await timestampEngine({ device: { destroy() {} } }, { resolveTimestampsAsync })
    for (const at of [100, 116, 132]) engine.step(at)
    finish?.(9)
    await flush()
    engine.step(148)
    finish?.(3)
    await flush()
    // [9, 3] -> 6; duplicating the pending sample ([9, 9, 9, 3]) would give 7.5.
    expect(engine.getPerfCounters().gpuMs).toBeCloseTo(6)
    engine.step(164)
    fail?.(new Error('pool reset'))
    await flush()
    engine.step(180)
    finish?.(12)
    await flush()
    expect(engine.getPerfCounters().gpuMs).toBeCloseTo(8)
    await engine.dispose()
  })

  const drawPasses = (r: MockRenderer, calls: number[]) => {
    for (const n of calls) {
      r.info.reset()
      r.info.render.drawCalls += n
      r.info.render.triangles += n * 20
    }
  }
  const counterCases: [string, (r: MockRenderer, engine: ViewerEngine) => void][] = [
    ['accumulating renderer', () => {}],
    ['auto-reset in render()', (r) => r.render.mockImplementation(() => drawPasses(r, [12]))],
    ['multi-pass custom pass', (r, e) => e.setRenderPass(() => drawPasses(r, [10, 2]))],
    ['non-writable info.reset', (r) => Object.defineProperty(r.info, 'reset', { writable: false })],
  ]

  test.each(counterCases)('reports exact per-frame draw counts: %s', async (name, setup) => {
    const { engine, renderer } = await webglEngine({ externalLoop: true })
    renderer.info.autoReset = name !== 'accumulating renderer'
    setup(renderer, engine)
    for (let i = 0; i < 4; i++) engine.step()
    expect(engine.getPerfCounters()).toMatchObject({ drawCalls: 12, triangles: 240 })
    await engine.dispose()
  })
})

test('producer budgets include earlier frame phases and reset outside the frame', async () => {
  let now = 100
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const { engine } = await webglEngine({ externalLoop: true })
  try {
    engine.onFrame('pre', () => {
      now += 9
    })
    engine.onFrame('build', () => expect(now - frameWorkStartedAt()).toBe(9))
    engine.step(1000)
    now += 20
    expect(frameWorkStartedAt()).toBe(now)
  } finally {
    await engine.dispose()
    clock.mockRestore()
  }
})

test('engine picking includes compiled addresses, transformed drag hits and picking suppression', async () => {
  const { BoxGeometry, Matrix4, MeshStandardMaterial, PerspectiveCamera } = await import('three')
  const { engine } = await webglEngine({ paused: true })
  const geometry = new BoxGeometry()
  const material = new MeshStandardMaterial()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  camera.position.set(0, 0, 5)
  camera.lookAt(0, 0, 0)
  engine.setCamera(camera)
  const revision = { epoch: 'pick', sequence: 1 }
  engine.compiler.expectRevision(revision)
  try {
    engine.compiler.apply({
      revision,
      upsert: [
        {
          key: 'element_pick#one',
          address: 'element_pick#one',
          nodeId: 'element_pick',
          storeyId: '',
          geometryHash: 'box',
          material,
          matrix: new Matrix4(),
          part: {
            partId: 'body',
            materialSlot: 'body',
            bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
            positions: geometry.attributes.position!.array as Float32Array,
            normals: geometry.attributes.normal!.array as Float32Array,
            indices: geometry.index!.array as Uint16Array,
          },
        },
      ],
    })
    expect(engine.pick(0, 0)[0]).toMatchObject({
      nodeId: 'element_pick',
      subId: 'element_pick#one',
      slotId: 'body',
    })
    const restore = engine.compiler.suppressPicking('element_pick')
    expect(engine.pick(0, 0)).toHaveLength(0)
    restore()
    engine.compiler.preview('element_pick#one', new Matrix4().makeTranslation(3, 0, 0))
    expect(engine.pick(0, 0)).toHaveLength(0)
    camera.position.x = 3
    camera.lookAt(3, 0, 0)
    expect(engine.pick(0, 0)[0]!.point[0]).toBeCloseTo(3)
  } finally {
    await engine.dispose()
    geometry.dispose()
    material.dispose()
  }
})

test('custom render pipelines retain cells for capture cameras even when a pass throws', async () => {
  const { BoxGeometry, Matrix4, MeshStandardMaterial, PerspectiveCamera } = await import('three')
  const { engine } = await webglEngine({ externalLoop: true })
  const geometry = new BoxGeometry()
  const material = new MeshStandardMaterial()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  camera.position.set(0, 0, 5)
  camera.updateMatrixWorld(true)
  engine.setCamera(camera)
  const revision = { epoch: 'cull', sequence: 1 }
  engine.compiler.expectRevision(revision)
  try {
    engine.compiler.apply({
      revision,
      upsert: [0, 1000].map((x) => ({
        key: `element_${x}`,
        address: `element_${x}`,
        nodeId: `element_${x}`,
        storeyId: '',
        geometryHash: 'box',
        material,
        matrix: new Matrix4().makeTranslation(x, 0, 0),
        part: {
          partId: 'body',
          materialSlot: 'body',
          bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
          positions: geometry.attributes.position!.array as Float32Array,
          normals: geometry.attributes.normal!.array as Float32Array,
          indices: geometry.index!.array as Uint16Array,
        },
      })),
    })
    const visible = () =>
      [...engine.compiler.cells.values()].filter((cell) => cell.group.visible).length
    engine.setRenderPass(() => {
      expect(visible()).toBe(2)
      const capture = new PerspectiveCamera(60, 1, 0.1, 100)
      capture.position.set(1000, 0, 5)
      engine.compiler.renderCulled(capture, [], () => {
        expect(visible()).toBe(1)
        const visibleCell = [...engine.compiler.cells.values()].find((cell) => cell.group.visible)!
        expect(visibleCell.bounds.min.x).toBeGreaterThan(900)
      })
      expect(visible()).toBe(2)
      throw new Error('pass failed')
    })
    expect(() => engine.step()).toThrow('pass failed')
    expect(visible()).toBe(2)
  } finally {
    await engine.dispose()
    geometry.dispose()
    material.dispose()
  }
})

for (const suspended of ['paused', 'hidden', 'external', 'lost'] as const) {
  test(`compiler task continuations stop when the engine becomes ${suspended}`, async () => {
    const { ElementNode } = await import('@pascal-app/core')
    const document = new SceneDocument()
    document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.createNodes([
        {
          node: ElementNode.parse({
            id: 'element_task',
            containedIn: null,
            bimClass: 'building-element-proxy',
          }),
        },
      ]),
    )
    const active = losableDevice()
    const canvas = createCanvas()
    const renderer = createMockRenderer(canvas, {
      backend: { isWebGPUBackend: true, device: active.device },
    })
    const engine = await createViewerEngine({
      ...baseOptions(canvas, () => renderer),
      backend: 'webgpu',
      gpu: gpuFor(active.device),
    })
    let builds = 0
    const detach = engine.compileDocument(document, {
      owns: () => true,
      preview: () => null,
      changed: () => {},
      build: () => {
        builds++
        return { primitives: [], dependencies: [] }
      },
    })
    try {
      engine.documentCompiler!.invalidateAll()
      if (suspended === 'paused') engine.setPaused(true)
      if (suspended === 'external') engine.setExternalLoop(true)
      if (suspended === 'hidden') Object.assign(fakeDocument, { visibilityState: 'hidden' })
      if (suspended === 'lost') {
        active.lose('test loss')
        await Promise.resolve()
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(builds).toBe(0)
      await engine.documentCompiler!.flush(Infinity)
      expect(builds).toBe(1)
    } finally {
      detach()
      await engine.dispose()
      document.dispose()
    }
  })
}

test('setRenderPass culls compiled cells per camera with nested shadow pass and throw restoration', async () => {
  const { BoxGeometry, Matrix4, MeshStandardMaterial, PerspectiveCamera } = await import('three')
  const { engine } = await webglEngine({ externalLoop: true })
  const boxGeo = new BoxGeometry(1, 1, 1)
  const boxMat = new MeshStandardMaterial()
  const revision = { epoch: 'nest', sequence: 1 }
  engine.compiler.expectRevision(revision)
  const boxPart = {
    partId: 'box',
    materialSlot: 'body',
    positions: boxGeo.attributes.position!.array as Float32Array,
    normals: boxGeo.attributes.normal!.array as Float32Array,
    indices: boxGeo.index!.array as Uint16Array,
    bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5] as [number, number, number, number, number, number],
    castShadow: true,
  }
  try {
    engine.compiler.apply({
      revision,
      upsert: [
        {
          key: 'element_near#0',
          address: 'element_near#0',
          nodeId: 'element_near',
          storeyId: '',
          part: boxPart,
          geometryHash: 'box',
          material: boxMat,
          matrix: new Matrix4().makeTranslation(0, 0, 0),
        },
        {
          key: 'element_far#0',
          address: 'element_far#0',
          nodeId: 'element_far',
          storeyId: '',
          part: boxPart,
          geometryHash: 'box',
          material: boxMat,
          matrix: new Matrix4().makeTranslation(1000, 0, 0),
        },
      ],
    })
    const mainCam = new PerspectiveCamera(60, 1, 0.1, 100)
    mainCam.position.set(0, 0, 5)
    mainCam.lookAt(0, 0, 0)
    mainCam.updateMatrixWorld()
    engine.setCamera(mainCam)

    const shadowCam = new PerspectiveCamera(60, 1, 0.1, 100)
    shadowCam.position.set(1000, 0, 5)
    shadowCam.lookAt(1000, 0, 0)
    shadowCam.updateMatrixWorld()

    let mainVisible = 0
    let shadowVisible = 0
    const visibleCells = () => [...engine.compiler.cells.values()].filter((c) => c.group.visible)
    // Renderer invokes Scene hooks with four arguments. The inherited Object3D types
    // describe the six-argument geometry hooks instead.
    engine.setRenderPass((renderer, sc, cam) => {
      Reflect.apply(sc.onBeforeRender, sc, [renderer, sc, cam, null])
      mainVisible = visibleCells().length
      expect(visibleCells()[0]!.bounds.min.x).toBeLessThan(100)
      // Nested shadow pass viewing the far cell must see only the far cell
      Reflect.apply(sc.onBeforeRender, sc, [renderer, sc, shadowCam, null])
      shadowVisible = visibleCells().length
      expect(visibleCells()[0]!.bounds.min.x).toBeGreaterThan(900)
      Reflect.apply(sc.onAfterRender, sc, [renderer, sc, shadowCam, null])
      expect(visibleCells()[0]!.bounds.min.x).toBeLessThan(100)
      Reflect.apply(sc.onAfterRender, sc, [renderer, sc, cam, null])
    })
    engine.step()
    expect(mainVisible).toBe(1)
    expect(shadowVisible).toBe(1)
    expect(visibleCells().length).toBe(2)

    // Throwing mid-pass still restores every hidden cell and original callbacks
    const origBefore = engine.scene.onBeforeRender
    engine.setRenderPass((renderer, sc, cam) => {
      Reflect.apply(sc.onBeforeRender, sc, [renderer, sc, cam, null])
      throw new Error('pass boom')
    })
    expect(() => engine.step()).toThrow('pass boom')
    expect(engine.scene.onBeforeRender).toBe(origBefore)
    expect(visibleCells().length).toBe(2)
  } finally {
    await engine.dispose()
    boxGeo.dispose()
    boxMat.dispose()
  }
})

test('custom passes can restore the lifecycle guard after frame entry without trusting intervening hooks', async () => {
  const canvas = createCanvas()
  const pipeline = { finishRenderList(_list: unknown) {} }
  let hook: ReturnType<WebGPURenderer['getRenderObjectFunction']> = null
  const renderer = Object.assign(
    createMockRenderer(canvas, {
      backend: { draw() {}, beginBundle() {}, addBundle() {}, get() {} },
      onRender(scene, camera) {
        pipeline.finishRenderList({ scene, camera, bundles: [], lightsArray: [], opaque: [] })
      },
    }),
    {
      drawingPipeline: pipeline,
      getRenderObjectFunction: () => hook,
      setRenderObjectFunction: (next: typeof hook) => {
        hook = next
      },
      renderObject() {},
      getMRT: () => null,
      getRenderTarget: () => null,
      contextNode: { version: 0 },
      opaque: true,
      transparent: true,
    },
  )
  const engine = await createViewerEngine({
    ...baseOptions(canvas, () => renderer),
    externalLoop: true,
    gpu: null,
  })
  const guard = renderer.getRenderObjectFunction()
  try {
    expect(guard).toBeFunction()
    const external = () => {}
    renderer.setRenderObjectFunction(external)
    engine.step()
    expect(engine.renderBundleStats.skippedReason).toBe('no-beauty-pass')
    engine.setRenderPass((gl, scene, camera) => {
      gl.setRenderObjectFunction(guard)
      gl.render(scene, camera)
      gl.setRenderObjectFunction(external)
    })
    engine.step()
    expect(engine.renderBundleStats.skippedReason).toBe('no-stable-cell')
    expect(renderer.getRenderObjectFunction()).toBe(external)
    engine.setRenderPass(null)
    engine.step()
    expect(engine.renderBundleStats.skippedReason).toBe('no-beauty-pass')
  } finally {
    await engine.dispose()
  }
})

test('pending document builds keep stable GPU bundles while changed cells warm up', async () => {
  const { ElementNode } = await import('@pascal-app/core')
  const document = new SceneDocument()
  document.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([
      {
        node: ElementNode.parse({
          id: 'element_lod',
          containedIn: null,
          bimClass: 'building-element-proxy',
        }),
      },
    ]),
  )
  const canvas = createCanvas()
  const geometry = new BoxGeometry()
  const material = new MeshStandardMaterial()
  const meshes = Array.from({ length: 8 }, (_, i) => {
    const mesh = new Mesh(geometry, material)
    if (i >= 4) mesh.position.x = 64
    mesh.updateMatrixWorld()
    return mesh
  })
  const groups: BundleGroup[] = []
  const pipeline = {
    finishRenderList(_list: unknown) {},
    project(group: BundleGroup) {
      groups.push(group)
    },
  }
  const context = { currentPass: { executeBundles() {} }, renderBundles: [] }
  const handles = new WeakMap<BundleGroup, object>()
  const backend = {
    beginBundle() {},
    addBundle(_context: object, _bundle: { bundleGroup: BundleGroup }) {},
    get(target: { bundleGroup?: BundleGroup }) {
      if (!target.bundleGroup) return context
      const group = target.bundleGroup
      if (!handles.has(group)) handles.set(group, {})
      return { bundleGPU: handles.get(group), renderObjects: [] }
    },
  }
  const renderer = Object.assign(
    createMockRenderer(canvas, {
      backend,
      onRender(scene, camera) {
        groups.length = 0
        pipeline.finishRenderList({
          scene,
          camera,
          bundles: groups,
          lightsArray: [],
          opaque: meshes.map((object) => ({
            object,
            material,
            groupOrder: 0,
            z: 0,
            clippingContext: { cacheKey: '' },
          })),
        })
        for (const bundleGroup of groups) backend.addBundle(context, { bundleGroup })
      },
    }),
    {
      drawingPipeline: pipeline,
      getRenderObjectFunction: () => null,
      getMRT: () => null,
      getRenderTarget: () => null,
      contextNode: { version: 0 },
      opaque: true,
      transparent: true,
    },
  )
  const engine = await createViewerEngine({
    ...baseOptions(canvas, () => renderer),
    externalLoop: true,
    gpu: null,
  })
  engine.scene.add(...meshes)
  const pending = Promise.withResolvers<{ primitives: []; dependencies: [] }>()
  try {
    for (let i = 0; i < 4; i++) engine.step()
    expect(engine.renderBundleStats.replayedGroups).toBe(2)
    const unchanged = groups[1]
    engine.compileDocument(document, {
      owns: () => true,
      preview: () => null,
      changed: () => {},
      build: () => pending.promise,
    })
    engine.step()
    expect(engine.documentCompiler!.pendingCount).toBeGreaterThan(0)
    expect(engine.renderBundleStats).toEqual({ groups: 2, bundledDraws: 8, replayedGroups: 2 })
    meshes[0]!.userData.batchVersion = 2
    engine.step()
    expect(groups).toEqual([unchanged!])
    expect(engine.renderBundleStats).toEqual({ groups: 1, bundledDraws: 4, replayedGroups: 1 })
  } finally {
    pending.resolve({ primitives: [], dependencies: [] })
    await engine.dispose()
    document.dispose()
    geometry.dispose()
    material.dispose()
  }
})

test('pending uploads and off-screen map checks do not veto settled visible draws', async () => {
  const canvas = createCanvas()
  const geometry = new BoxGeometry()
  const material = new MeshStandardMaterial()
  const mesh = new Mesh(geometry, material)
  const hidden = new MeshStandardMaterial()
  hidden.userData.pendingTextures = 1
  const large = new Texture({ width: 2048, height: 2048 } as never)
  const small = new Texture({ width: 16, height: 16 } as never)
  large.needsUpdate = small.needsUpdate = true
  const uploading = new MeshStandardMaterial({ map: large, normalMap: small })
  const pipeline = { finishRenderList(_list: unknown) {} }
  const renderer = Object.assign(
    createMockRenderer(canvas, {
      backend: { beginBundle() {}, addBundle() {}, get() {} },
      onRender(scene, camera) {
        pipeline.finishRenderList({
          scene,
          camera,
          bundles: [],
          lightsArray: [],
          opaque: [
            { object: mesh, material, groupOrder: 0, z: 0, clippingContext: { cacheKey: '' } },
          ],
        })
      },
    }),
    {
      drawingPipeline: pipeline,
      getRenderObjectFunction: () => null,
      getMRT: () => null,
      getRenderTarget: () => null,
      contextNode: { version: 0 },
      opaque: true,
      transparent: true,
      initTexture() {},
    },
  )
  const engine = await createViewerEngine({
    ...baseOptions(canvas, () => renderer),
    externalLoop: true,
    gpu: null,
  })
  engine.scene.add(mesh)
  let settled = true
  let capture = false
  engine.connectRenderResources({
    ...viewerRenderResources,
    hasPendingTexturePrewarm: () => true,
    drainTexturePrewarmQueue: () => 0,
    materialMapsSettled: (mat) => mat === uploading || (mat === material && settled),
    captureActive: () => capture,
  })
  stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  globals.document = undefined
  const mounted = await create(
    createElement(ViewerEngineContext.Provider, { value: engine }, createElement(PerfMonitor)),
  )
  globals.document = fakeDocument
  try {
    const probe = (
      fakeWindow as EventTarget & {
        __pascalPerf: {
          renderBundleStats(): ViewerEngine['renderBundleStats'] &
            ViewerEngine['renderBundleDiagnostics']
          shadowLedger(): ReturnType<typeof readShadowLedger>
        }
      }
    ).__pascalPerf
    expect(probe.shadowLedger()).toEqual(readShadowLedger())
    const pending = engine.prewarmMaterialTextures([hidden])
    engine.step()
    const snapshot = probe.renderBundleStats()
    expect(snapshot).toMatchObject({
      groups: 0,
      bundledDraws: 0,
      replayedGroups: 0,
      skippedReason: 'no-stable-cell',
      totalOpaque: 1,
      eligibleCount: 1,
      materialRejected: 0,
    })
    settled = false
    engine.step()
    await pending
    expect(snapshot.eligibleCount).toBe(1)
    expect(probe.renderBundleStats()).toMatchObject({
      totalOpaque: 1,
      eligibleCount: 0,
      materialRejected: 1,
    })
    settled = true
    const upload = engine.prewarmMaterialTextures([uploading])
    engine.step()
    expect(probe.renderBundleStats().eligibleCount).toBe(1)
    engine.step()
    expect(engine.renderBundleDiagnostics.eligibleCount).toBe(1)
    await upload
    capture = true
    engine.step()
    expect(engine.renderBundleStats.skippedReason).toBe('bypassed')
    expect(probe.renderBundleStats().totalOpaque).toBe(0)
  } finally {
    await mounted.unmount()
    await engine.dispose()
    for (const resource of [geometry, material, hidden, uploading, large, small]) resource.dispose()
  }
})

test('ViewerEngine drains pending texture prewarm across frames and stops waking once empty', async () => {
  clearMaterialCache()
  const originalLoadAsync = TextureLoader.prototype.loadAsync
  TextureLoader.prototype.loadAsync = async (url: string) => {
    const tex = new Texture({ complete: true, naturalWidth: 32, naturalHeight: 32 } as never)
    tex.userData.__url = url
    return tex
  }
  const { engine, renderer } = await webglEngine({ externalLoop: true })
  const initialized: Texture[] = []
  Object.assign(renderer, {
    _initialized: true,
    initTexture: (tex: Texture) => initialized.push(tex),
  })
  try {
    createMaterialFromPreset(
      MaterialPresetPayloadSchema.parse({
        maps: {
          albedoMap: 'https://cdn.example.com/engine-a.png',
          normalMap: 'https://cdn.example.com/engine-n.png',
          roughnessMap: 'https://cdn.example.com/engine-r.png',
          metalnessMap: 'https://cdn.example.com/engine-m.png',
          aoMap: 'https://cdn.example.com/engine-ao.png',
        },
        mapProperties: {},
      }),
    )
    await flush()
    expect(hasPendingTexturePrewarm()).toBe(true)

    const atDraw: number[] = []
    engine.setRenderPass(() => {
      atDraw.push(initialized.length)
    })
    const requestSpy = spyOn(engine, 'requestFrame')
    engine.step()
    expect(atDraw).toEqual([2])
    expect(initialized.length).toBe(4)
    expect(hasPendingTexturePrewarm()).toBe(true)
    expect(requestSpy).toHaveBeenCalledWith('texture-prewarm')

    requestSpy.mockClear()
    engine.step()
    expect(initialized.length).toBe(5)
    expect(hasPendingTexturePrewarm()).toBe(false)
    expect(requestSpy).not.toHaveBeenCalled()
  } finally {
    TextureLoader.prototype.loadAsync = originalLoadAsync
    clearMaterialCache()
    await engine.dispose()
  }
})

test('ViewerEngine does not wake for texture prewarm it cannot drain', async () => {
  clearMaterialCache()
  const texture = new Texture({ complete: true, naturalWidth: 16, naturalHeight: 16 } as never)
  texture.needsUpdate = true
  const { enqueueTexturePrewarm } = await import('../lib/materials')

  // Renderer without initTexture must not spin on global prewarm entries.
  const withoutInit = await webglEngine({ externalLoop: true })
  const otherRenderer = { initTexture() {} }
  const withInit = await webglEngine({ externalLoop: true })
  Object.assign(withInit.renderer, { _initialized: true, initTexture() {} })
  try {
    expect(enqueueTexturePrewarm(texture)).toBe(true)
    const noInitSpy = spyOn(withoutInit.engine, 'requestFrame')
    withoutInit.engine.step()
    expect(noInitSpy).not.toHaveBeenCalledWith('texture-prewarm')

    // Renderer with initTexture must not spin on prewarm entries owned by another renderer.
    clearMaterialCache()
    const owned = new Texture({ complete: true, naturalWidth: 16, naturalHeight: 16 } as never)
    owned.needsUpdate = true
    expect(enqueueTexturePrewarm(owned, otherRenderer)).toBe(true)
    const otherOwnerSpy = spyOn(withInit.engine, 'requestFrame')
    withInit.engine.step()
    expect(otherOwnerSpy).not.toHaveBeenCalledWith('texture-prewarm')
  } finally {
    clearMaterialCache()
    await withoutInit.engine.dispose()
    await withInit.engine.dispose()
  }
})

test('resolved material maps prewarm once per renderer version, with an oversized map occupying its own frame', async () => {
  const { engine, renderer } = await webglEngine({ externalLoop: true })
  const cache = new Map<Texture, { initialized: boolean; version: number }>()
  const uploads: Texture[] = []
  Object.assign(renderer, {
    _textures: cache,
    initTexture(texture: Texture) {
      uploads.push(texture)
      cache.set(texture, { initialized: true, version: texture.version })
    },
  })
  const large = new Texture({ width: 2048, height: 2048 } as never)
  const small = new Texture({ width: 16, height: 16 } as never)
  large.needsUpdate = small.needsUpdate = true
  const material = new MeshStandardMaterial({ map: large, normalMap: small, roughnessMap: small })
  try {
    let ready = false
    const wait = engine.prewarmMaterialTextures([material, material])!.then(() => {
      ready = true
    })
    engine.step()
    await Promise.resolve()
    expect(uploads).toEqual([large])
    expect(ready).toBe(false)
    engine.step()
    await wait
    expect(uploads).toEqual([large, small])
    expect(engine.prewarmMaterialTextures([material])).toBeUndefined()
    small.needsUpdate = true
    const changed = engine.prewarmMaterialTextures([material])
    engine.step()
    await changed
    expect(uploads).toEqual([large, small, small])
  } finally {
    await engine.dispose()
    material.dispose()
    large.dispose()
    small.dispose()
  }
})

test('textures upload behind a loading screen, and wait while a capture holds the frame', async () => {
  const { engine, renderer } = await webglEngine({ externalLoop: true })
  const uploaded: Texture[] = []
  Object.assign(renderer, { initTexture: (tex: Texture) => uploaded.push(tex) })
  const map = new Texture({ width: 8, height: 8 } as never)
  map.needsUpdate = true
  const material = new MeshStandardMaterial({ map })
  const releaseFrame = holdLiveFrame()
  const releaseLoad = engine.holdFirstDraw()
  try {
    void engine.prewarmMaterialTextures([material])
    releaseLoad()
    engine.step()
    expect(uploaded).toEqual([])
    const loading = engine.holdFirstDraw()
    engine.step()
    expect(uploaded).toEqual([map])
    loading()
  } finally {
    releaseFrame()
    await engine.dispose()
    material.dispose()
    map.dispose()
  }
})

test('a late map assignment is uploaded before its waiting material becomes ready', async () => {
  const { engine, renderer } = await webglEngine({ externalLoop: true })
  const uploaded: Texture[] = []
  Object.assign(renderer, { initTexture: (tex: Texture) => uploaded.push(tex) })
  const material = new MeshStandardMaterial()
  material.userData.pendingTextures = 1
  const map = new Texture({ width: 8, height: 8 } as never)
  map.needsUpdate = true
  try {
    let ready = false
    const wait = engine.prewarmMaterialTextures([material])!.then(() => {
      ready = true
    })
    engine.step()
    await Promise.resolve()
    expect(ready).toBe(false)
    material.map = map
    material.userData.pendingTextures = 0
    engine.step()
    await wait
    expect(uploaded).toEqual([map])
  } finally {
    await engine.dispose()
    material.dispose()
    map.dispose()
  }
})

async function measuredEngine(
  options: Record<string, unknown> = {},
  gpuMs = 21,
  features = ['timestamp-query'],
) {
  const canvas = createCanvas()
  const onSubmittedWorkDone = mock(async () => {})
  const device = { features, queue: { onSubmittedWorkDone } }
  const resolveTimestampsAsync = mock(async () => gpuMs)
  const beginRender = () => {}
  const renderer = Object.assign(createMockRenderer(canvas), {
    inspector: { beginRender },
    resolveTimestampsAsync,
  })
  const engine = await createViewerEngine({
    ...baseOptions(canvas, ({ trackTimestamp }) => {
      renderer.backend = { isWebGPUBackend: true, device, trackTimestamp }
      return renderer
    }),
    gpu: gpuFor(device),
    dpr: 2,
    maxDpr: 2,
    externalLoop: true,
    ...options,
  })
  engine.connectRenderResources(viewerRenderResources)
  const walk = async (count = 24) => {
    for (let i = 0; i < count; i++) {
      engine.camera.position.z++
      nowMs += 50
      engine.step(nowMs)
      await flush()
    }
  }
  return { engine, canvas, renderer, walk, onSubmittedWorkDone, beginRender }
}

test('automatic timing uses the granted device feature without queue or inspector instrumentation', async () => {
  for (const [features, trackTimestamp, enabled] of [
    [['timestamp-query'], undefined, true],
    [['timestamp-query'], false, false],
    [[], undefined, false],
  ] as const) {
    const { engine, renderer, walk, onSubmittedWorkDone, beginRender } = await measuredEngine(
      { trackTimestamp },
      8,
      [...features],
    )
    try {
      nowMs += 4000
      await walk()
      expect(renderer.backend?.trackTimestamp).toBe(enabled)
      expect(renderer.resolveTimestampsAsync).toHaveBeenCalledTimes(enabled ? 24 : 0)
      expect(renderer.inspector.beginRender).toBe(beginRender)
      expect(onSubmittedWorkDone).not.toHaveBeenCalled()
      expect(engine.dynamicResolution.effectiveScale).toBe(1)
      expect(engine.pixelRatio).toBe(2)
    } finally {
      await engine.dispose()
    }
  }
})

test('an empty r187 query pool cannot replay a stale long GPU frame', async () => {
  const { engine, renderer, walk } = await measuredEngine()
  try {
    nowMs = 4000
    await walk(3)
    renderer.backend!.timestampQueryPool = { render: { currentQueryIndex: 0 } }
    await walk()
    expect(renderer.resolveTimestampsAsync).toHaveBeenCalledTimes(3)
    expect(engine.pixelRatio).toBe(2)
  } finally {
    await engine.dispose()
  }
})

test('WebGL2 without timestamps stays native during sustained 50 ms camera movement', async () => {
  const { engine, renderer } = await webglEngine({ dpr: 2, maxDpr: 2, externalLoop: true })
  try {
    for (nowMs = 0; nowMs <= 9000; nowMs += 50) {
      engine.camera.position.x++
      engine.step(nowMs)
      expect(engine.dynamicResolution.effectiveScale).toBe(1)
    }
    expect(renderer.setPixelRatio.mock.calls).toEqual([[2]])
  } finally {
    await engine.dispose()
  }
})

test('renderer initialization, display changes and pending document compilation hold native resolution', async () => {
  const { ElementNode } = await import('@pascal-app/core')
  const document = new SceneDocument()
  document.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([
      {
        node: ElementNode.parse({
          id: 'element_drs',
          containedIn: null,
          bimClass: 'building-element-proxy',
        }),
      },
    ]),
  )
  const pending = Promise.withResolvers<{ primitives: []; dependencies: [] }>()
  const { engine, walk } = await measuredEngine()
  try {
    nowMs += 3000
    await walk(20)
    expect(engine.pixelRatio).toBe(2)
    await walk(10)
    expect(engine.pixelRatio).toBeLessThan(2)
    engine.resize(900, 600, 2)
    expect(engine.pixelRatio).toBe(2)
    nowMs += 3000
    await walk(20)
    expect(engine.dynamicResolution.effectiveScale).toBe(1)
    await walk(10)
    expect(engine.pixelRatio).toBeLessThan(2)
    const detach = engine.compileDocument(document, {
      owns: () => true,
      preview: () => null,
      changed: () => {},
      build: () => pending.promise,
    })
    await walk(1)
    expect(engine.pixelRatio).toBe(2)
    await walk()
    expect(engine.documentCompiler!.pendingCount).toBeGreaterThan(0)
    expect(engine.dynamicResolution.effectiveScale).toBe(1)
    detach()
    await walk()
    expect(engine.pixelRatio).toBeLessThan(2)
  } finally {
    pending.resolve({ primitives: [], dependencies: [] })
    await engine.dispose()
    document.dispose()
  }
})

test('internal post targets scale without canvas writes, including ownership changes and recovery', async () => {
  const { engine, renderer, walk } = await measuredEngine()
  let ownsTargets = true
  engine.setRenderPass(
    () => {},
    () => ownsTargets,
  )
  try {
    nowMs = 4000
    renderer.setPixelRatio.mockClear()
    await walk(40)
    expect(engine.pixelRatio).toBe(1.5)
    expect(engine.viewRequest?.viewport.dpr).toBe(1.5)
    expect(renderer.setPixelRatio).not.toHaveBeenCalled()
    engine.step(nowMs + 500)
    expect(engine.pixelRatio).toBe(2)
    expect(renderer.setPixelRatio).not.toHaveBeenCalled()
    nowMs += 500
    await walk(40)
    expect(renderer.setPixelRatio).not.toHaveBeenCalled()
    ownsTargets = false
    await walk(2)
    ownsTargets = true
    await walk(2)
    expect(renderer.setPixelRatio.mock.calls).toEqual([[1.5], [2]])
    expect(renderer.setSize).toHaveBeenCalledTimes(1)
  } finally {
    await engine.dispose()
  }
})

test('moving draws scale the backing store, leaving CSS size and stationary frames native', async () => {
  const { engine, renderer, walk } = await measuredEngine()
  try {
    nowMs = 4000
    for (let i = 0; i < 40; i++) {
      await walk(1)
      expect(engine.viewRequest!.viewport.dpr).toBe(engine.pixelRatio)
    }
    expect(engine.dynamicResolution.active).toBe(true)
    expect(engine.pixelRatio).toBeLessThan(2)
    expect(renderer.setPixelRatio.mock.calls.length).toBe(engine.dynamicResolution.stepCount + 1)
    expect(renderer.setSize).toHaveBeenCalledTimes(1)
    expect(engine.viewportSize).toEqual({ width: 800, height: 600 })
    engine.step(nowMs + 500)
    expect(engine.dynamicResolution.effectiveScale).toBe(1)
    expect(engine.pixelRatio).toBe(2)
    expect(renderer.setPixelRatio).toHaveBeenLastCalledWith(2)
  } finally {
    await engine.dispose()
  }
})

test('snapshot creation, standard size and overlapping host captures bypass DRS', async () => {
  let captureActive = false
  const { engine, walk } = await measuredEngine({ captureActive: () => captureActive })
  nowMs = 4000
  try {
    await walk()
    expect(engine.pixelRatio).toBeLessThan(2)
    await expect(
      engine.captureSnapshot({
        holdLive: false,
        standardSize: { w: 2400, h: 1600 },
        createPipeline: async () => {
          expect(engine.pixelRatio).toBe(2)
          await walk()
          expect(engine.pixelRatio).toBe(2)
          return {
            applyEnvironment() {},
            dispose() {},
            async capture() {
              expect(engine.viewRequest?.viewport).toEqual({ width: 2400, height: 1600, dpr: 1 })
              await walk()
              expect(engine.dynamicResolution.active).toBe(false)
              captureActive = true
              throw new Error('export cancelled')
            },
          }
        },
      }),
    ).rejects.toThrow('export cancelled')
    await walk()
    expect(engine.pixelRatio).toBe(2)
    captureActive = false
    await walk()
    expect(engine.pixelRatio).toBeLessThan(2)
  } finally {
    await engine.dispose()
  }
})

test('disabled drawing and opt-out stay at native DPR under motion', async () => {
  for (const options of [{ dynamicResolution: false }, { disableDraw: true }]) {
    const { engine, walk } = await measuredEngine(options)
    try {
      nowMs += 4000
      await walk(40)
      expect(engine.dynamicResolution).toEqual({ active: false, effectiveScale: 1, stepCount: 0 })
    } finally {
      await engine.dispose()
    }
  }
})

test('on-demand input scales under sustained load, then delivers a native frame before rest', async () => {
  const { engine, canvas } = await measuredEngine({
    renderMode: 'on-demand',
    externalLoop: false,
    settleMs: 65,
  })
  nowMs = 4000
  try {
    for (let i = 0; i < 20; i++) {
      fire(canvas, 'wheel')
      advanceRaf(nowMs + 40, 40)
      await flush()
    }
    expect(engine.pixelRatio).toBeLessThan(2)
    advanceRaf(nowMs + 800)
    expect(engine.pixelRatio).toBe(2)
    expect(engine.getFrameDemandState().resting).toBe(true)
  } finally {
    await engine.dispose()
  }
})

test('the island capture session bypasses scaling until its last owner exits', async () => {
  const { engine, walk } = await measuredEngine()
  nowMs = 4000
  const capture = (owner: string, active: boolean) =>
    emitter.emit('camera-controls:capture-session', { owner, active })
  try {
    await walk()
    expect(engine.dynamicResolution.active).toBe(true)
    capture('sheet', true)
    capture('export', true)
    capture('sheet', false)
    await walk()
    expect(engine.pixelRatio).toBe(2)
    capture('export', false)
    await walk()
    expect(engine.dynamicResolution.active).toBe(true)
  } finally {
    capture('sheet', false)
    capture('export', false)
    await engine.dispose()
  }
})

test('render-scoped uniform arrays upload exact packed changes once per live GPU destination', async () => {
  const canvas = createCanvas()
  const nodeFrame = { renderId: 1 }
  const data = new Float32Array(8).subarray(2, 6)
  const binding = {
    isNodeUniformBuffer: true,
    nodeUniform: { isArrayBufferNode: true, updateType: 'render' },
    buffer: data,
    updateRanges: [] as number[],
    target: {},
  }
  const updateBinding = mock((_binding: typeof binding) => {})
  const backend = {
    isWebGPUBackend: true,
    get: (b: typeof binding) => ({ buffer: b.target }),
    updateBinding,
  }
  const renderer = Object.assign(createMockRenderer(canvas, { backend }), { _nodes: { nodeFrame } })
  const info = Object.assign(renderer.info, { calls: 1 })
  const engine = await createViewerEngine({
    ...baseOptions(canvas, () => renderer),
    externalLoop: true,
    gpu: gpuFor(losableDevice().device),
  })
  const next = () => {
    nodeFrame.renderId = ++info.calls
  }
  const other = { ...binding, target: {} }
  try {
    backend.updateBinding(binding)
    backend.updateBinding(other)
    next()
    backend.updateBinding(binding)
    backend.updateBinding(other)
    expect(updateBinding).toHaveBeenCalledTimes(2)
    data[2] = -0
    next()
    backend.updateBinding(binding)
    backend.updateBinding(other)
    expect(updateBinding).toHaveBeenCalledTimes(4)
    other.target = {}
    backend.updateBinding(other)
    expect(updateBinding).toHaveBeenCalledTimes(5)
    binding.updateRanges.push(1)
    backend.updateBinding(binding)
    binding.updateRanges.length = 0
    next()
    backend.updateBinding(binding)
    expect(updateBinding).toHaveBeenCalledTimes(7)
    binding.nodeUniform.updateType = 'object'
    backend.updateBinding(binding)
    backend.updateBinding(binding)
    expect(updateBinding).toHaveBeenCalledTimes(9)
  } finally {
    await engine.dispose()
  }
  expect(backend.updateBinding).toBe(updateBinding)
})

test('stationary initial builds run all producers and present on progress, movement, Walk and completion', async () => {
  const { engine, renderer } = await webglEngine({ renderMode: 'on-demand', maxFps: 50 })
  let built = 0
  let posted = 0
  let bytes = 0
  let pending = true
  engine.onFrame('build', () => {
    built++
    if (pending) engine.frameBudget!.allowColdBuild(true)
    engine.frameBudget!.chargeBytes(bytes)
  })
  engine.onFrame('post', () => {
    posted++
  })
  const draws = () => renderer.render.mock.calls.length
  try {
    advanceRaf(400)
    expect(built).toBeGreaterThan(15)
    expect(posted).toBe(built)
    expect(draws()).toBeGreaterThan(0)
    expect(draws()).toBeLessThan(built)
    const previous = draws()
    bytes = 2 * 1024 * 1024
    advanceRaf(420)
    expect(draws()).toBe(previous + 1)
    bytes = 0
    engine.camera.position.x++
    advanceRaf(440)
    expect(draws()).toBe(previous + 2)
    const release = engine.paceWalkFrames()
    advanceRaf(460)
    release()
    expect(draws()).toBe(previous + 3)
    pending = false
    advanceRaf(480)
    expect(draws()).toBe(previous + 4)
    settle()
    expect(rafQueue.size).toBe(0)
  } finally {
    await engine.dispose()
  }
})

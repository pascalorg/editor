import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { SlabNode, sceneRegistry, useScene } from '@pascal-app/core'
import { SceneDocument } from '@pascal-app/core/document'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { DefaultLoadingManager, Group, type PerspectiveCamera } from 'three'
import { TimestampQuery, WebGPURenderer } from 'three/webgpu'
import { useDaylightRooms } from '../components/viewer/use-daylight-rooms'
import { daylightRooms } from '../lib/daylight/rooms'
import { FRAME_SETTLE_MS, holdViewerFrames, requestViewerFrame } from '../lib/frame-demand'
import { frameWorkStartedAt } from '../lib/frame-work'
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
      gpu: gpuFor({ destroy }),
    })
    expect(fallback.backend).toBe('webgl')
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

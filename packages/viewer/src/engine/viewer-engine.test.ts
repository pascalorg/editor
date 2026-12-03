import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { sceneRegistry, useScene } from '@pascal-app/core'
import { SceneDocument } from '@pascal-app/core/document'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import {
  BoxGeometry,
  DefaultLoadingManager,
  DirectionalLight,
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
} from 'three'
import { TimestampQuery, WebGPURenderer } from 'three/webgpu'
import { useDaylightRooms } from '../components/viewer/use-daylight-rooms'
import { daylightRooms } from '../lib/daylight/rooms'
import {
  FRAME_SETTLE_MS,
  holdViewerFrames,
  PENDING_WORK_STALL_MS,
  requestViewerFrame,
} from '../lib/frame-demand'
import { isLiveFrameHeld } from '../lib/live-frame-hold'
import { getSceneTheme } from '../lib/scene-themes'
import { SHADOW_SETTLE_FRAMES } from '../lib/shadow-cache'
import type { SnapshotCaptureResult, SnapshotPipeline } from '../lib/snapshot-pipeline'
import {
  createViewerEngine,
  ENGINE_FRAME_PHASES,
  type EngineDeviceLossInfo,
  type EngineGpuDeviceLike,
  EnginePerfCollector,
  type EngineRendererCreateParams,
  ViewerEngine,
} from './index'

type EventListenerEntry = (event: unknown) => void

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<EventListenerEntry>>()

  addEventListener(type: string, listener: EventListenerEntry): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: EventListenerEntry): void {
    this.listeners.get(type)?.delete(listener)
  }

  dispatch(type: string, event: unknown = {}): void {
    const set = this.listeners.get(type)
    if (!set) return
    for (const listener of [...set]) listener(event)
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0
  }
}

class FakeCanvas extends FakeEventTarget {
  clientWidth = 800
  clientHeight = 600
  width = 800
  height = 600
  getContext(_contextId: 'webgl2'): unknown {
    return {}
  }
}

type MockRenderer = {
  init: ReturnType<typeof mock<() => Promise<void>>>
  render: ReturnType<typeof mock<(scene: unknown, camera: unknown) => void>>
  setSize: ReturnType<typeof mock<(width: number, height: number, updateStyle?: boolean) => void>>
  setPixelRatio: ReturnType<typeof mock<(dpr: number) => void>>
  dispose: ReturnType<typeof mock<() => Promise<void>>>
  toneMapping: number
  toneMappingExposure: number
  shadowMap: { enabled: boolean; type: number }
  info: {
    autoReset: boolean
    render: { drawCalls: number; triangles: number }
    memory: { geometries: number; textures: number; total: number }
    reset(): void
  }
  backend?: { device?: EngineGpuDeviceLike }
  domElement: HTMLCanvasElement
}

function createMockRenderer(
  canvas: HTMLCanvasElement,
  overrides: {
    init?: () => Promise<void>
    dispose?: () => Promise<void>
    onRender?: (scene: unknown, camera: unknown) => void
    device?: EngineGpuDeviceLike
    drawCallsPerFrame?: number
    trianglesPerFrame?: number
  } = {},
): MockRenderer {
  const drawCallsPerFrame = overrides.drawCallsPerFrame ?? 12
  const trianglesPerFrame = overrides.trianglesPerFrame ?? 240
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
      info.render.drawCalls += drawCallsPerFrame
      info.render.triangles += trianglesPerFrame
      overrides.onRender?.(scene, camera)
    }),
    setSize: mock(() => {}),
    setPixelRatio: mock(() => {}),
    dispose: mock(overrides.dispose ?? (async () => {})),
    toneMapping: 0,
    toneMappingExposure: 1,
    shadowMap: { enabled: false, type: 0 },
    info,
    backend: overrides.device ? { device: overrides.device } : undefined,
    domElement: canvas,
  }
}

// Hand-driven rAF queue & monotonic test clock.
let nowMs = 0
let nextRafId = 1
const rafQueue = new Map<number, FrameRequestCallback>()
const globals = globalThis as Record<string, unknown>
const savedGlobals: Record<string, unknown> = {}
let fakeWindow: FakeEventTarget & { devicePixelRatio: number; location: { search: string } }
let fakeDocument: FakeEventTarget & { visibilityState: string }

function stubGlobal(name: string, value: unknown): void {
  if (!(name in savedGlobals)) savedGlobals[name] = globals[name]
  globals[name] = value
}

function advanceRaf(untilMs: number, stepMs = 20): number {
  let executed = 0
  while (nowMs < untilMs) {
    nowMs = Math.min(untilMs, nowMs + stepMs)
    const callbacks = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of callbacks) cb(nowMs)
    executed += callbacks.length
  }
  return executed
}

function createFakeControls() {
  const target = new FakeEventTarget()
  return {
    _needsUpdate: false,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatch: target.dispatch.bind(target),
    listenerCount: target.listenerCount.bind(target),
  }
}

function webglOnlyOptions(canvas: FakeCanvas, mockRenderer: MockRenderer) {
  return {
    canvas: canvas as unknown as HTMLCanvasElement,
    gpu: null,
    probeCanvas: { getContext: () => ({}) },
    createRenderer: () => mockRenderer as unknown as WebGPURenderer,
    now: () => nowMs,
    bridgeGlobalDemand: false,
  }
}

beforeEach(() => {
  nowMs = 0
  nextRafId = 1
  rafQueue.clear()
  stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  })
  stubGlobal('cancelAnimationFrame', (id: number) => {
    rafQueue.delete(id)
  })
  fakeWindow = Object.assign(new FakeEventTarget(), {
    devicePixelRatio: 2,
    location: { search: '' },
  })
  fakeDocument = Object.assign(new FakeEventTarget(), {
    visibilityState: 'visible',
    createElement: () => new FakeCanvas(),
  })
  stubGlobal('window', fakeWindow)
  stubGlobal('document', fakeDocument)
})

afterEach(() => {
  for (const [name, value] of Object.entries(savedGlobals)) {
    if (value === undefined) delete globals[name]
    else globals[name] = value
  }
  for (const name of Object.keys(savedGlobals)) delete savedGlobals[name]
  rafQueue.clear()
})

describe('ViewerEngine', () => {
  test('owns empty compiledRoot and islandRoot groups on scene and initializes cleanly', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      renderMode: 'on-demand',
    })
    try {
      expect(engine.isReady).toBe(true)
      expect(engine.isDisposed).toBe(false)
      expect(engine.backend).toBe('webgl')
      expect(engine.renderer).toBe(renderer as unknown as WebGPURenderer)
      expect(engine.compiledRoot.parent).toBe(engine.scene)
      expect(engine.islandRoot.parent).toBe(engine.scene)
      expect(engine.compiledRoot.children).toHaveLength(0)
      expect(engine.islandRoot.children).toHaveLength(0)
      expect(engine.camera).toBeInstanceOf(PerspectiveCamera)
    } finally {
      await engine.dispose()
    }
  })

  test('step() advances all six phases in exact order once per step', async () => {
    const canvas = new FakeCanvas()
    const events: string[] = []
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      onRender: () => events.push('draw'),
    })
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      externalLoop: true,
      maxFps: 50,
    })
    try {
      const seenDts: number[] = []
      const seenNows: number[] = []
      for (const phase of ENGINE_FRAME_PHASES) {
        engine.onFrame(phase, (dt, now) => {
          events.push(phase)
          if (phase === 'pre') {
            seenDts.push(dt)
            seenNows.push(now)
          }
        })
      }

      engine.step()
      expect(events).toEqual(['pre', 'update', 'build', 'compile', 'render', 'draw', 'post'])
      expect(renderer.render).toHaveBeenCalledTimes(1)
      expect(seenDts[0]).toBeCloseTo(0.02)
      expect(seenNows[0]).toBeCloseTo(0.02)

      events.length = 0
      engine.step(1000)
      engine.step(1025)
      expect(events).toEqual([
        'pre',
        'update',
        'build',
        'compile',
        'render',
        'draw',
        'post',
        'pre',
        'update',
        'build',
        'compile',
        'render',
        'draw',
        'post',
      ])
      expect(renderer.render).toHaveBeenCalledTimes(3)
      expect(seenDts[1]).toBeCloseTo(0)
      expect(seenDts[2]).toBeCloseTo(0.025)
      expect(seenNows[2]).toBeCloseTo(0.045)
    } finally {
      await engine.dispose()
    }
  })

  test('on-demand mode draws through the 1.5 s settle period, then rests with zero scheduled frames', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      renderMode: 'on-demand',
      maxFps: 50,
    })
    try {
      expect(rafQueue.size).toBe(1)
      expect(engine.getFrameDemandState().resting).toBe(false)

      advanceRaf(FRAME_SETTLE_MS + 100)
      const drawnAtRest = renderer.render.mock.calls.length
      expect(drawnAtRest).toBeGreaterThan(50)
      expect(rafQueue.size).toBe(0)
      expect(engine.getFrameDemandState().resting).toBe(true)
      expect(engine.getFrameDemandState().rests).toBe(1)

      // While idle, no frames are scheduled or drawn.
      advanceRaf(nowMs + 10_000)
      expect(renderer.render.mock.calls.length).toBe(drawnAtRest)
      expect(rafQueue.size).toBe(0)
    } finally {
      await engine.dispose()
    }
  })

  test('daylight lets an on-demand engine rest during readiness and task work, then wakes for publication', async () => {
    const tasks: { callback: () => void; signal: AbortSignal; due: number }[] = []
    stubGlobal('scheduler', {
      postTask(callback: () => void, { signal, delay }: { signal: AbortSignal; delay: number }) {
        tasks.push({ callback, signal, due: nowMs + delay })
        return Promise.resolve()
      },
    })
    const clock = spyOn(performance, 'now').mockImplementation(() => nowMs)
    const advanceDaylight = (until: number) => {
      while (nowMs < until) {
        advanceRaf(Math.min(until, nowMs + 20))
        const index = tasks.findIndex((task) => !task.signal.aborted && task.due <= nowMs)
        if (index >= 0) tasks.splice(index, 1)[0]!.callback()
      }
    }
    const previousScene = useScene.getState()
    const previousWall = sceneRegistry.nodes.get('wall_waiting')
    sceneRegistry.nodes.set('wall_waiting', new Group())
    stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useScene.setState({
      nodes: { wall_waiting: { id: 'wall_waiting', type: 'wall' } },
      dirtyNodes: new Set(['wall_waiting']),
    } as never)
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      bridgeGlobalDemand: true,
      renderMode: 'on-demand',
      maxFps: 50,
    })
    let allowCommit = false
    let committed = false
    const original = daylightRooms.prepare.bind(daylightRooms)
    const prepare = spyOn(daylightRooms, 'prepare').mockImplementation((input, options) => {
      const job = original(input, options)
      const advance = job.advance,
        commit = job.commit
      job.advance = () => allowCommit && advance()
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
    const frameState = (mounted.scene.instance as any).__r3f.root.getState()
    const stop = engine.onFrame('update', (dt) => {
      for (const subscriber of frameState.internal.subscribers)
        subscriber.ref.current(frameState, dt)
    })
    try {
      advanceDaylight(1900)
      expect(prepare).not.toHaveBeenCalled()
      expect(engine.getFrameDemandState().resting).toBe(true)
      useScene.setState({ dirtyNodes: new Set() })
      const draws = renderer.render.mock.calls.length
      advanceDaylight(4000)
      expect(prepare).toHaveBeenCalledTimes(1)
      expect(committed).toBe(false)
      expect(rafQueue.size).toBe(0)
      expect(renderer.render.mock.calls.length).toBe(draws)
      allowCommit = true
      advanceDaylight(4060)
      expect(committed).toBe(true)
      advanceDaylight(6000)
      expect(engine.getFrameDemandState().resting).toBe(true)
    } finally {
      clock.mockRestore()
      stop()
      prepare.mockRestore()
      await mounted.unmount()
      await engine.dispose()
      useScene.setState(previousScene, true)
      if (previousWall) sceneRegistry.nodes.set('wall_waiting', previousWall)
      else sceneRegistry.nodes.delete('wall_waiting')
    }
  })

  test('nested holds keep an on-demand loop drawing until every hold is released', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      renderMode: 'on-demand',
      maxFps: 50,
    })
    try {
      advanceRaf(FRAME_SETTLE_MS + 100)
      expect(rafQueue.size).toBe(0)

      const releaseA = engine.holdFrames('drag')
      const releaseB = engine.holdFrames('animation')
      expect(rafQueue.size).toBe(1)

      advanceRaf(nowMs + 6000)
      expect(rafQueue.size).toBe(1)
      expect(engine.getFrameDemandState().resting).toBe(false)

      // Releasing one hold (even twice, idempotently) keeps the other hold active.
      releaseA()
      releaseA()
      advanceRaf(nowMs + 4000)
      expect(rafQueue.size).toBe(1)

      // Releasing the final hold lets the settle window finish, then rests.
      releaseB()
      advanceRaf(nowMs + FRAME_SETTLE_MS + 100)
      expect(rafQueue.size).toBe(0)
      expect(engine.getFrameDemandState().resting).toBe(true)
    } finally {
      await engine.dispose()
    }
  })

  test('stalled pending work stops keeping an on-demand loop awake after the 3 s cutoff', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    let pending = 4
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      renderMode: 'on-demand',
      maxFps: 50,
      pendingWork: () => pending,
    })
    try {
      // Past 1.5 s settle, moving/fresh pending work keeps drawing until 3 s stall cutoff.
      advanceRaf(FRAME_SETTLE_MS + 500)
      expect(rafQueue.size).toBe(1)
      expect(engine.getFrameDemandState().resting).toBe(false)

      // Once pending stays stuck at 4 for PENDING_WORK_STALL_MS (3000 ms), loop rests.
      advanceRaf(PENDING_WORK_STALL_MS + 200)
      expect(rafQueue.size).toBe(0)
      expect(engine.getFrameDemandState().resting).toBe(true)

      // When pending work moves again and wakes the loop, it resumes until settling.
      pending = 0
      engine.requestFrame('builds')
      expect(rafQueue.size).toBe(1)
      advanceRaf(nowMs + FRAME_SETTLE_MS + 100)
      expect(rafQueue.size).toBe(0)
    } finally {
      await engine.dispose()
    }
  })

  test('input, keyboard, asset, document, global demand, and camera-controls wakes resume a resting loop', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const document = new SceneDocument()
    const controls = createFakeControls()
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      bridgeGlobalDemand: true,
      document,
      controls,
      renderMode: 'on-demand',
      maxFps: 50,
    })
    try {
      advanceRaf(FRAME_SETTLE_MS + 100)
      expect(rafQueue.size).toBe(0)

      // 1. Canvas pointer input wake
      const beforePointer = renderer.render.mock.calls.length
      canvas.dispatch('pointerdown')
      expect(rafQueue.size).toBe(1)
      advanceRaf(nowMs + FRAME_SETTLE_MS + 100)
      expect(renderer.render.mock.calls.length).toBeGreaterThan(beforePointer)
      expect(rafQueue.size).toBe(0)

      // 2. Window keyboard input wake
      fakeWindow.dispatch('keydown')
      expect(rafQueue.size).toBe(1)
      advanceRaf(nowMs + FRAME_SETTLE_MS + 100)
      expect(rafQueue.size).toBe(0)

      // 3. Asset loading manager wake
      DefaultLoadingManager.onLoad?.()
      expect(rafQueue.size).toBe(1)
      advanceRaf(nowMs + FRAME_SETTLE_MS + 100)
      expect(rafQueue.size).toBe(0)

      // 4. Document transient preview wake
      document.transient.publish('tool', { overrides: { wall_1: { height: 3 } } })
      expect(rafQueue.size).toBe(1)
      advanceRaf(nowMs + FRAME_SETTLE_MS + 100)
      expect(rafQueue.size).toBe(0)

      // 5. Global requestViewerFrame & holdViewerFrames bridge
      requestViewerFrame('plugin')
      expect(rafQueue.size).toBe(1)
      const releaseGlobal = holdViewerFrames('walkthrough')
      advanceRaf(nowMs + 4000)
      expect(rafQueue.size).toBe(1)
      releaseGlobal()
      advanceRaf(nowMs + FRAME_SETTLE_MS + 100)
      expect(rafQueue.size).toBe(0)

      // 6. Camera-controls instant move (`_needsUpdate`) and smooth transition hold
      controls._needsUpdate = true
      expect(rafQueue.size).toBe(1)
      advanceRaf(nowMs + FRAME_SETTLE_MS + 100)
      expect(rafQueue.size).toBe(0)

      controls.dispatch('transitionstart')
      expect(rafQueue.size).toBe(1)
      advanceRaf(nowMs + 5000)
      expect(rafQueue.size).toBe(1)
      controls.dispatch('rest')
      advanceRaf(nowMs + FRAME_SETTLE_MS + 100)
      expect(rafQueue.size).toBe(0)

      // Waking after a long rest advances by a single interval rather than the whole rest.
      const observedDts: number[] = []
      const stopDt = engine.onFrame('pre', (dt) => observedDts.push(dt))
      nowMs += 60_000
      engine.requestFrame('after-long-rest')
      advanceRaf(nowMs + 20, 20)
      stopDt()
      expect(observedDts).toHaveLength(1)
      expect(observedDts[0]).toBeCloseTo(0.02)

      const demandState = engine.getFrameDemandState()
      expect(demandState.wakes.pointer).toBeGreaterThanOrEqual(1)
      expect(demandState.wakes.key).toBeGreaterThanOrEqual(1)
      expect(demandState.wakes.asset).toBeGreaterThanOrEqual(1)
      expect(demandState.wakes.transient).toBeGreaterThanOrEqual(1)
      expect(demandState.wakes.camera).toBeGreaterThanOrEqual(2)
    } finally {
      await engine.dispose()
      document.dispose()
    }
  })

  test('continuous mode never rests', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      renderMode: 'continuous',
      maxFps: 50,
    })
    try {
      advanceRaf(10_000, 20)
      expect(rafQueue.size).toBe(1)
      expect(engine.getFrameDemandState().mode).toBe('continuous')
      expect(engine.getFrameDemandState().resting).toBe(false)
      expect(engine.getFrameDemandState().rests).toBe(0)
      expect(renderer.render.mock.calls.length).toBeGreaterThan(450)
    } finally {
      await engine.dispose()
    }
  })

  test('respects maxFps cap and dynamic setMaxFps changes', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      renderMode: 'continuous',
      maxFps: 20,
    })
    try {
      // Simulate a 60 Hz display (~16 ms per rAF) for 1 second under a 20 fps cap.
      advanceRaf(1000, 16)
      const framesAt20 = renderer.render.mock.calls.length
      expect(framesAt20).toBeGreaterThanOrEqual(18)
      expect(framesAt20).toBeLessThanOrEqual(21)

      // Lower the cap to 10 fps and simulate another second.
      engine.setMaxFps(10)
      advanceRaf(2000, 16)
      const framesAt10 = renderer.render.mock.calls.length - framesAt20
      expect(framesAt10).toBeGreaterThanOrEqual(9)
      expect(framesAt10).toBeLessThanOrEqual(11)
    } finally {
      await engine.dispose()
    }
  })

  test('falls back to WebGL when WebGPU is unavailable or its init fails', async () => {
    const canvas = new FakeCanvas()
    const createParams: EngineRendererCreateParams[] = []
    const destroyDevice = mock(() => {})
    const failingWebGpuDispose = mock(async () => {})
    const webglRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)

    // Case 1: navigator.gpu absent -> WebGL fallback directly.
    const engineNoGpu = await createViewerEngine({
      canvas: canvas as unknown as HTMLCanvasElement,
      gpu: null,
      probeCanvas: { getContext: () => ({}) },
      createRenderer: (params) => {
        createParams.push(params)
        return webglRenderer as unknown as WebGPURenderer
      },
      now: () => nowMs,
      bridgeGlobalDemand: false,
      externalLoop: true,
    })
    expect(engineNoGpu.backend).toBe('webgl')
    expect(createParams).toHaveLength(1)
    expect(createParams[0]!.forceWebGL).toBe(true)
    await engineNoGpu.dispose()

    // Case 2: WebGPU device acquired, but WebGPU renderer init throws -> WebGL fallback + device reclaimed.
    createParams.length = 0
    const engineInitFallback = await createViewerEngine({
      canvas: canvas as unknown as HTMLCanvasElement,
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => ({ destroy: destroyDevice }),
        }),
      },
      probeCanvas: { getContext: () => ({}) },
      createRenderer: (params) => {
        createParams.push(params)
        if (params.device) {
          return createMockRenderer(canvas as unknown as HTMLCanvasElement, {
            init: async () => {
              throw new Error('adapter init failed')
            },
            dispose: failingWebGpuDispose,
          }) as unknown as WebGPURenderer
        }
        return createMockRenderer(
          canvas as unknown as HTMLCanvasElement,
        ) as unknown as WebGPURenderer
      },
      now: () => nowMs,
      bridgeGlobalDemand: false,
      externalLoop: true,
    })
    expect(engineInitFallback.backend).toBe('webgl')
    expect(createParams.map((p) => Boolean(p.forceWebGL))).toEqual([false, true])
    expect(failingWebGpuDispose).toHaveBeenCalledTimes(1)
    expect(destroyDevice).toHaveBeenCalledTimes(1)
    await engineInitFallback.dispose()
  })

  test('resize caps DPR by maxDpr and updates camera aspect and renderer dimensions', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      maxDpr: 1.5,
      dpr: 3,
      width: 640,
      height: 320,
      externalLoop: true,
    })
    try {
      expect(engine.pixelRatio).toBe(1.5)
      expect(renderer.setPixelRatio).toHaveBeenLastCalledWith(1.5)
      expect(renderer.setSize).toHaveBeenLastCalledWith(640, 320, false)
      expect((engine.camera as PerspectiveCamera).aspect).toBeCloseTo(2)

      engine.resize(1000, 500, 2.5)
      expect(engine.pixelRatio).toBe(1.5)
      expect(renderer.setPixelRatio).toHaveBeenLastCalledWith(1.5)
      expect(renderer.setSize).toHaveBeenLastCalledWith(1000, 500, false)
      expect((engine.camera as PerspectiveCamera).aspect).toBeCloseTo(2)

      engine.setMaxDpr(1)
      expect(engine.pixelRatio).toBe(1)
      expect(renderer.setPixelRatio).toHaveBeenLastCalledWith(1)
    } finally {
      await engine.dispose()
    }
  })

  test('invalidateShadows marks cached shadow lights via shadow-cache and wakes resting loop', async () => {
    const canvas = new FakeCanvas()
    const sun = new DirectionalLight(0xffffff, 1)
    sun.castShadow = true
    sun.shadow.autoUpdate = false
    sun.position.set(10, 20, 10)
    const shadowDraws: boolean[] = []

    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      onRender: () => {
        shadowDraws.push(sun.shadow.needsUpdate)
        sun.shadow.needsUpdate = false
      },
    })
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      renderMode: 'on-demand',
      maxFps: 50,
    })
    try {
      engine.scene.add(sun, sun.target)
      // Settle initial shadow frames and enter idle rest.
      advanceRaf(FRAME_SETTLE_MS + 200)
      expect(rafQueue.size).toBe(0)
      shadowDraws.length = 0

      // One extra manual step while settled draws no shadow pass.
      engine.step()
      expect(shadowDraws).toEqual([false])

      // Invalidating shadows wakes the resting loop and flags the next SHADOW_SETTLE_FRAMES draws.
      shadowDraws.length = 0
      engine.invalidateShadows()
      expect(rafQueue.size).toBe(1)

      for (let i = 0; i < SHADOW_SETTLE_FRAMES + 1; i++) {
        engine.step()
      }
      expect(shadowDraws).toEqual([
        ...Array.from({ length: SHADOW_SETTLE_FRAMES }, () => true),
        false,
      ])
    } finally {
      await engine.dispose()
    }
  })

  test('perf counters report frame counts, draw calls, triangles, visible census, and demand state', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      drawCallsPerFrame: 17,
      trianglesPerFrame: 340,
    })
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      externalLoop: true,
    })
    try {
      const box = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
      engine.compiledRoot.add(box)

      engine.step()
      const counters = engine.getPerfCounters()
      expect(counters.frames).toBe(1)
      expect(counters.drawCalls).toBe(17)
      expect(counters.triangles).toBe(340)
      expect(counters.geometries).toBe(3)
      expect(counters.textures).toBe(2)
      expect(counters.gpuBytes).toBe(4096)
      expect(counters.meshes).toBe(1)
      expect(counters.frameDemand.mode).toBeNull()
    } finally {
      await engine.dispose()
    }
  })

  test('captureSnapshot delegates to the snapshot pipeline, holds live frames, and disposes transient pipelines', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const fakeResult: SnapshotCaptureResult = {
      blob: new Blob(['ok'], { type: 'image/webp' }),
      outW: 1920,
      outH: 1080,
    }
    let liveHeldDuringCapture = false
    const applyEnvironment = mock(() => {})
    const capture = mock(async () => {
      liveHeldDuringCapture = isLiveFrameHeld()
      return fakeResult
    })
    const disposePipeline = mock(() => {})
    const createPipeline = mock(async () => ({
      applyEnvironment,
      capture,
      dispose: disposePipeline,
    }))

    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      externalLoop: true,
      createSnapshotPipeline: createPipeline,
    })
    try {
      const result = await engine.captureSnapshot({
        captureMode: 'standard',
        standardSize: { w: 1920, h: 1080 },
        environment: {
          theme: getSceneTheme('studio'),
          transparent: false,
          grade: true,
          edges: 'soft',
        },
      })
      expect(result).toBe(fakeResult)
      expect(liveHeldDuringCapture).toBe(true)
      expect(isLiveFrameHeld()).toBe(false)
      expect(createPipeline).toHaveBeenCalledTimes(1)
      expect(applyEnvironment).toHaveBeenCalledTimes(1)
      expect(capture).toHaveBeenCalledTimes(1)
      expect(disposePipeline).toHaveBeenCalledTimes(1)

      // Caller-owned pipeline is reused without being disposed by captureSnapshot.
      const callerPipeline: SnapshotPipeline = {
        applyEnvironment: mock(() => {}),
        capture: mock(async () => fakeResult),
        dispose: mock(() => {}),
      }
      await engine.captureSnapshot({ pipeline: callerPipeline, captureMode: 'viewport' })
      expect(callerPipeline.capture).toHaveBeenCalledTimes(1)
      expect(callerPipeline.dispose).not.toHaveBeenCalled()
    } finally {
      await engine.dispose()
    }
  })

  test('?disable=draw steps on a timer without submitting draws and clears timer on dispose', async () => {
    fakeWindow.location.search = '?disable=draw'
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      renderMode: 'on-demand',
      maxFps: 100, // 10 ms interval
    })
    let ticks = 0
    engine.onFrame('update', () => {
      ticks++
    })

    // No rAF scheduled under ?disable=draw; timer steps phases without drawing.
    expect(rafQueue.size).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 45))
    expect(ticks).toBeGreaterThanOrEqual(2)
    expect(renderer.render).not.toHaveBeenCalled()

    await engine.dispose()
    const ticksAfterDispose = ticks
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(ticks).toBe(ticksAfterDispose)
  })

  test('dispose releases renderer, destroys owned WebGPU device, detaches listeners, and stops scheduling', async () => {
    const canvas = new FakeCanvas()
    const controls = createFakeControls()
    let resolveLost: ((info: EngineDeviceLossInfo) => void) | null = null
    const removeDeviceListener = mock(() => {})
    const destroyDevice = mock(() => {
      resolveLost?.({ reason: 'destroyed', message: 'disposed' })
    })
    const device: EngineGpuDeviceLike = {
      destroy: destroyDevice,
      lost: new Promise((resolve) => {
        resolveLost = resolve
      }),
      addEventListener: mock(() => {}),
      removeEventListener: removeDeviceListener,
    }
    const onDeviceLost = mock(() => {})
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, { device })

    const engine = await createViewerEngine({
      canvas: canvas as unknown as HTMLCanvasElement,
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => device,
        }),
      },
      createRenderer: () => renderer as unknown as WebGPURenderer,
      controls,
      renderMode: 'on-demand',
      now: () => nowMs,
      bridgeGlobalDemand: false,
      onDeviceLost,
    })

    expect(engine.backend).toBe('webgpu')
    expect(rafQueue.size).toBe(1)
    expect(canvas.listenerCount('pointerdown')).toBe(1)
    expect(controls.listenerCount('transitionstart')).toBe(1)

    await engine.dispose()
    // Second dispose is idempotent.
    await engine.dispose()

    expect(engine.isDisposed).toBe(true)
    expect(rafQueue.size).toBe(0)
    expect(renderer.dispose).toHaveBeenCalledTimes(1)
    expect(destroyDevice).toHaveBeenCalledTimes(1)
    expect(removeDeviceListener).toHaveBeenCalledTimes(1)
    expect(canvas.listenerCount('pointerdown')).toBe(0)
    expect(controls.listenerCount('transitionstart')).toBe(0)
    // Intentional dispose must not fire unexpected device-loss callback.
    await Promise.resolve()
    expect(onDeviceLost).not.toHaveBeenCalled()

    // Further requests or steps after dispose do not schedule or draw.
    const drawsBefore = renderer.render.mock.calls.length
    engine.requestFrame('after-dispose')
    engine.step()
    expect(rafQueue.size).toBe(0)
    expect(renderer.render.mock.calls.length).toBe(drawsBefore)
  })

  test('dispose during in-flight async init releases the renderer and device once init settles', async () => {
    const canvas = new FakeCanvas()
    let finishInit: (() => void) | null = null
    const destroyDevice = mock(() => {})
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      init: () =>
        new Promise<void>((resolve) => {
          finishInit = resolve
        }),
    })

    const engine = new ViewerEngine({
      canvas: canvas as unknown as HTMLCanvasElement,
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => ({ destroy: destroyDevice }),
        }),
      },
      createRenderer: () => renderer as unknown as WebGPURenderer,
      now: () => nowMs,
      bridgeGlobalDemand: false,
    })

    // Wait until renderer.init() has started, then dispose before it finishes.
    await new Promise((resolve) => setTimeout(resolve, 0))
    const disposePromise = engine.dispose()
    finishInit?.()
    await disposePromise

    expect(engine.isDisposed).toBe(true)
    expect(rafQueue.size).toBe(0)
    expect(renderer.dispose).toHaveBeenCalledTimes(1)
    expect(destroyDevice).toHaveBeenCalledTimes(1)
  })

  test('unexpected WebGPU device loss notifies callback and pauses rendering', async () => {
    const canvas = new FakeCanvas()
    let triggerLost: ((info: EngineDeviceLossInfo) => void) | null = null
    const device: EngineGpuDeviceLike = {
      destroy: mock(() => {}),
      lost: new Promise((resolve) => {
        triggerLost = resolve
      }),
    }
    const onDeviceLost = mock(() => {})
    const onError = mock(() => {})
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, { device })

    const engine = await createViewerEngine({
      canvas: canvas as unknown as HTMLCanvasElement,
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => device,
        }),
      },
      createRenderer: () => renderer as unknown as WebGPURenderer,
      renderMode: 'continuous',
      now: () => nowMs,
      bridgeGlobalDemand: false,
      onDeviceLost,
      onError,
    })
    try {
      expect(rafQueue.size).toBe(1)
      triggerLost?.({ reason: 'unknown', message: 'gpu reset' })
      await Promise.resolve()
      await Promise.resolve()

      expect(engine.isDeviceLost).toBe(true)
      expect(onDeviceLost).toHaveBeenCalledWith({ reason: 'unknown', message: 'gpu reset' })
      expect(onError).toHaveBeenCalledTimes(1)
      expect(rafQueue.size).toBe(0)

      // Stepping after device loss does not submit GPU draws.
      const drawsBefore = renderer.render.mock.calls.length
      engine.step()
      expect(renderer.render.mock.calls.length).toBe(drawsBefore)
    } finally {
      await engine.dispose()
    }
  })

  test('rest poll wakes a resting on-demand loop when pendingWork changes', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    let pending = 0
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      renderMode: 'on-demand',
      maxFps: 50,
      pendingWork: () => pending,
      restPollMs: 15,
    })
    try {
      advanceRaf(FRAME_SETTLE_MS + 100)
      expect(rafQueue.size).toBe(0)
      expect(engine.getFrameDemandState().resting).toBe(true)

      pending = 2
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(rafQueue.size).toBe(1)
      expect(engine.getFrameDemandState().resting).toBe(false)
      expect(engine.getFrameDemandState().wakes.builds).toBeGreaterThanOrEqual(1)
    } finally {
      await engine.dispose()
    }
  })

  test('setRenderMode switches between resting and continuous, and unpausing resets wall-time baseline', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      renderMode: 'on-demand',
      maxFps: 50,
    })
    try {
      advanceRaf(FRAME_SETTLE_MS + 100)
      expect(rafQueue.size).toBe(0)

      engine.setRenderMode('continuous')
      expect(rafQueue.size).toBe(1)
      advanceRaf(nowMs + 4000, 20)
      expect(rafQueue.size).toBe(1)

      // Pausing for a long wall-clock interval and resuming must not pass a huge dt.
      const observedDts: number[] = []
      const stopDt = engine.onFrame('pre', (dt) => observedDts.push(dt))
      engine.setPaused(true)
      expect(rafQueue.size).toBe(0)
      nowMs += 60_000
      engine.setPaused(false)
      expect(rafQueue.size).toBe(1)
      advanceRaf(nowMs + 40, 20)
      stopDt()
      expect(observedDts).toHaveLength(1)
      expect(observedDts[0]).toBeCloseTo(0.02)

      // Switching back to on-demand settles and rests.
      engine.setRenderMode('on-demand')
      advanceRaf(nowMs + FRAME_SETTLE_MS + 100, 20)
      expect(rafQueue.size).toBe(0)
      expect(engine.getFrameDemandState().resting).toBe(true)
    } finally {
      await engine.dispose()
    }
  })

  test('setRenderPass replaces direct renderer.render so only one render runs per frame', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const customPass = mock(() => {})
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      externalLoop: true,
    })
    try {
      engine.setRenderPass(customPass)
      engine.step()
      expect(customPass).toHaveBeenCalledTimes(1)
      expect(renderer.render).not.toHaveBeenCalled()

      engine.setRenderPass(null)
      engine.step()
      expect(renderer.render).toHaveBeenCalledTimes(1)
    } finally {
      await engine.dispose()
    }
  })

  test('pick returns empty hits on empty roots and resolves nodeId from compiledRoot meshes', async () => {
    const canvas = new FakeCanvas()
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      externalLoop: true,
      width: 400,
      height: 400,
    })
    try {
      expect(engine.pick(0, 0)).toEqual([])

      const mesh = new Mesh(new BoxGeometry(2, 2, 2), new MeshBasicMaterial())
      mesh.userData = { nodeId: 'wall_pick_1', partId: 'body', slotId: 'wall' }
      engine.compiledRoot.add(mesh)

      const hits = engine.pick(0, 0)
      expect(hits.length).toBeGreaterThanOrEqual(1)
      expect(hits[0]!.nodeId).toBe('wall_pick_1')
      expect(hits[0]!.partId).toBe('body')
      expect(hits[0]!.slotId).toBe('wall')
      expect(hits[0]!.object).toBe(mesh)
    } finally {
      await engine.dispose()
    }
  })

  test('disposal inside a phase aborts remaining callbacks and prevents any draw in the current frame', async () => {
    const canvas = new FakeCanvas()
    const events: string[] = []
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      onRender: () => events.push('plain-draw'),
    })
    const customPass = mock(() => {
      events.push('custom-draw')
    })
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      externalLoop: true,
    })
    engine.setRenderPass(customPass)
    let pendingDispose: Promise<void> | null = null
    engine.onFrame('pre', () => {
      events.push('pre-1')
      pendingDispose = engine.dispose()
    })
    engine.onFrame('pre', () => {
      events.push('pre-2')
    })
    engine.onFrame('update', () => events.push('update'))
    engine.onFrame('render', () => events.push('render'))
    engine.onFrame('post', () => events.push('post'))

    engine.step()
    await pendingDispose

    expect(events).toEqual(['pre-1'])
    expect(customPass).not.toHaveBeenCalled()
    expect(renderer.render).not.toHaveBeenCalled()

    // Disposing inside the render phase also aborts the draw and post phase.
    const events2: string[] = []
    const renderer2 = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      onRender: () => events2.push('plain-draw'),
    })
    const engine2 = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer2),
      externalLoop: true,
    })
    let pendingDispose2: Promise<void> | null = null
    engine2.onFrame('render', () => {
      events2.push('render-1')
      pendingDispose2 = engine2.dispose()
    })
    engine2.onFrame('post', () => events2.push('post'))

    engine2.step()
    await pendingDispose2

    expect(events2).toEqual(['render-1'])
    expect(renderer2.render).not.toHaveBeenCalled()
  })

  test('re-entrant step() from a frame callback is guarded and does not double-draw or skew dt', async () => {
    const canvas = new FakeCanvas()
    const observedDts: number[] = []
    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const engine = await createViewerEngine({
      ...webglOnlyOptions(canvas, renderer),
      externalLoop: true,
    })
    try {
      let nestedAttempted = false
      engine.onFrame('pre', (dt) => {
        observedDts.push(dt)
        if (!nestedAttempted) {
          nestedAttempted = true
          engine.step(9999)
        }
      })

      engine.step(1000)
      expect(renderer.render).toHaveBeenCalledTimes(1)
      expect(observedDts).toEqual([0])

      engine.step(1020)
      expect(renderer.render).toHaveBeenCalledTimes(2)
      expect(observedDts[1]).toBeCloseTo(0.02)

      // A throwing callback releases the frame execution guard so subsequent steps still run.
      const stopThrow = engine.onFrame('pre', () => {
        throw new Error('boom')
      })
      expect(() => engine.step(1040)).toThrow('boom')
      stopThrow()
      engine.step(1060)
      expect(renderer.render).toHaveBeenCalledTimes(3)
    } finally {
      await engine.dispose()
    }
  })

  test('hung WebGPU renderer.init() falls back promptly when dispose() awaits init() and cleans up later', async () => {
    const canvas = new FakeCanvas()
    let finishHungInit: (() => void) | null = null
    let setRenderTargetCalled = false
    const destroyDevice = mock(() => {})

    const enginePromise = createViewerEngine({
      canvas: canvas as unknown as HTMLCanvasElement,
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => ({ destroy: destroyDevice }),
        }),
      },
      probeCanvas: { getContext: () => ({}) },
      webgpuTimeoutMs: 15,
      createRenderer: (params) => {
        if (params.device) {
          // Exercise Three's actual `WebGPURenderer.prototype.dispose()`, which
          // awaits `this.init()` while `this._initPromise` is pending.
          const hungRenderer = Object.assign(
            createMockRenderer(canvas as unknown as HTMLCanvasElement),
            {
              _initPromise: null as Promise<unknown> | null,
              _initialized: false,
              setRenderTarget: mock(() => {
                setRenderTargetCalled = true
              }),
            },
          )
          hungRenderer.init = mock(() => {
            hungRenderer._initPromise ??= new Promise<void>((resolve) => {
              finishHungInit = resolve
            })
            return hungRenderer._initPromise as Promise<void>
          })
          hungRenderer.dispose = mock(() =>
            WebGPURenderer.prototype.dispose.call(hungRenderer as unknown as WebGPURenderer),
          )
          return hungRenderer as unknown as WebGPURenderer
        }
        return createMockRenderer(
          canvas as unknown as HTMLCanvasElement,
        ) as unknown as WebGPURenderer
      },
      now: () => nowMs,
      bridgeGlobalDemand: false,
      externalLoop: true,
    })

    const sentinel = Symbol('hung')
    const raced = await Promise.race([
      enginePromise,
      new Promise<typeof sentinel>((resolve) => setTimeout(() => resolve(sentinel), 250)),
    ])
    expect(raced).not.toBe(sentinel)
    const engine = raced as ViewerEngine
    try {
      expect(engine.isReady).toBe(true)
      expect(engine.backend).toBe('webgl')
      expect(destroyDevice).toHaveBeenCalledTimes(1)
      expect(setRenderTargetCalled).toBe(false)

      // Once the abandoned WebGPU init eventually resolves, Three's dispose() finishes cleanly.
      finishHungInit?.()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(setRenderTargetCalled).toBe(true)
    } finally {
      await engine.dispose()
    }
  })

  test('detects Three internal WebGL fallback after init(), honours webgpu-only preference, and watches active device', async () => {
    const canvas = new FakeCanvas()

    // Case 1: auto backend — WebGPURenderer internally falls back to WebGLBackend inside init().
    let triggerAbandonedLost: ((info: EngineDeviceLossInfo) => void) | null = null
    const destroyAbandoned = mock(() => {})
    const abandonedDevice: EngineGpuDeviceLike = {
      destroy: destroyAbandoned,
      lost: new Promise((resolve) => {
        triggerAbandonedLost = resolve
      }),
    }
    const onDeviceLost = mock(() => {})
    const internalFallbackRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    ;(internalFallbackRenderer as unknown as { backend: unknown }).backend = {
      isWebGPUBackend: true,
      device: abandonedDevice,
    }
    internalFallbackRenderer.init = mock(async () => {
      ;(internalFallbackRenderer as unknown as { backend: unknown }).backend = {
        isWebGLBackend: true,
      }
    })

    const engineAuto = await createViewerEngine({
      canvas: canvas as unknown as HTMLCanvasElement,
      backend: 'auto',
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => abandonedDevice,
        }),
      },
      probeCanvas: { getContext: () => ({}) },
      createRenderer: () => internalFallbackRenderer as unknown as WebGPURenderer,
      now: () => nowMs,
      bridgeGlobalDemand: false,
      externalLoop: true,
      onDeviceLost,
    })
    try {
      expect(engineAuto.backend).toBe('webgl')
      expect(destroyAbandoned).toHaveBeenCalledTimes(1)

      // Losing the unused WebGPU device must NOT pause or break the working WebGL renderer.
      triggerAbandonedLost?.({ reason: 'unknown', message: 'unused gpu reset' })
      await Promise.resolve()
      await Promise.resolve()
      expect(onDeviceLost).not.toHaveBeenCalled()
      expect(engineAuto.isDeviceLost).toBe(false)

      const drawsBefore = internalFallbackRenderer.render.mock.calls.length
      engineAuto.step()
      expect(internalFallbackRenderer.render.mock.calls.length).toBe(drawsBefore + 1)
    } finally {
      await engineAuto.dispose()
    }

    // Case 2: explicit webgpu preference must fail when Three internally falls back to WebGL.
    const destroyExplicit = mock(() => {})
    const disposeUnwantedWebGL = mock(async () => {})
    const explicitFallbackRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      dispose: disposeUnwantedWebGL,
    })
    ;(explicitFallbackRenderer as unknown as { backend: unknown }).backend = {
      isWebGPUBackend: true,
    }
    explicitFallbackRenderer.init = mock(async () => {
      ;(explicitFallbackRenderer as unknown as { backend: unknown }).backend = {
        isWebGLBackend: true,
      }
    })

    await expect(
      createViewerEngine({
        canvas: canvas as unknown as HTMLCanvasElement,
        backend: 'webgpu',
        gpu: {
          requestAdapter: async () => ({
            requestDevice: async () => ({ destroy: destroyExplicit }),
          }),
        },
        createRenderer: () => explicitFallbackRenderer as unknown as WebGPURenderer,
        now: () => nowMs,
        bridgeGlobalDemand: false,
        externalLoop: true,
      }),
    ).rejects.toThrow()
    expect(disposeUnwantedWebGL).toHaveBeenCalledTimes(1)
    expect(destroyExplicit).toHaveBeenCalledTimes(1)

    // Case 3: watches the device actually in use on renderer.backend.device when it differs from requested.
    let triggerRequestedLost: ((info: EngineDeviceLossInfo) => void) | null = null
    let triggerActiveLost: ((info: EngineDeviceLossInfo) => void) | null = null
    const destroyRequested = mock(() => {})
    const requestedDevice: EngineGpuDeviceLike = {
      destroy: destroyRequested,
      lost: new Promise((resolve) => {
        triggerRequestedLost = resolve
      }),
    }
    const activeDevice: EngineGpuDeviceLike = {
      destroy: mock(() => {}),
      lost: new Promise((resolve) => {
        triggerActiveLost = resolve
      }),
    }
    const onActiveDeviceLost = mock(() => {})
    const swappedDeviceRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    ;(swappedDeviceRenderer as unknown as { backend: unknown }).backend = {
      isWebGPUBackend: true,
      device: activeDevice,
    }

    const engineSwapped = await createViewerEngine({
      canvas: canvas as unknown as HTMLCanvasElement,
      backend: 'webgpu',
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => requestedDevice,
        }),
      },
      createRenderer: () => swappedDeviceRenderer as unknown as WebGPURenderer,
      now: () => nowMs,
      bridgeGlobalDemand: false,
      externalLoop: true,
      onDeviceLost: onActiveDeviceLost,
    })
    try {
      expect(destroyRequested).toHaveBeenCalledTimes(1)
      triggerRequestedLost?.({ reason: 'unknown', message: 'unused device' })
      await Promise.resolve()
      await Promise.resolve()
      expect(onActiveDeviceLost).not.toHaveBeenCalled()
      expect(engineSwapped.isDeviceLost).toBe(false)

      triggerActiveLost?.({ reason: 'unknown', message: 'active device lost' })
      await Promise.resolve()
      await Promise.resolve()
      expect(onActiveDeviceLost).toHaveBeenCalledWith({
        reason: 'unknown',
        message: 'active device lost',
      })
      expect(engineSwapped.isDeviceLost).toBe(true)
    } finally {
      await engineSwapped.dispose()
    }
  })

  test('failed createViewerEngine disposes installed camera controls interception and perf subscription', async () => {
    const canvas = new FakeCanvas()
    const controls = createFakeControls()
    const perfDisposeSpy = spyOn(EnginePerfCollector.prototype, 'dispose')

    try {
      await expect(
        createViewerEngine({
          canvas: canvas as unknown as HTMLCanvasElement,
          controls,
          gpu: null,
          probeCanvas: { getContext: () => null },
          now: () => nowMs,
          bridgeGlobalDemand: false,
        }),
      ).rejects.toThrow()

      expect(controls.listenerCount('transitionstart')).toBe(0)
      expect(controls.listenerCount('wake')).toBe(0)
      expect(controls.listenerCount('rest')).toBe(0)
      expect(controls.listenerCount('sleep')).toBe(0)

      const descriptor = Object.getOwnPropertyDescriptor(controls, '_needsUpdate')
      expect(descriptor).toBeDefined()
      expect('value' in descriptor!).toBe(true)
      expect(descriptor!.get).toBeUndefined()
      expect(descriptor!.set).toBeUndefined()

      expect(perfDisposeSpy).toHaveBeenCalledTimes(1)

      // Because `_needsUpdate` was restored to a plain data property, a subsequent
      // engine can attach to the same controls and receive instant-move wakes.
      const retryRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
      const retryEngine = await createViewerEngine({
        ...webglOnlyOptions(canvas, retryRenderer),
        controls,
        renderMode: 'on-demand',
      })
      try {
        advanceRaf(FRAME_SETTLE_MS + 100)
        expect(rafQueue.size).toBe(0)
        controls._needsUpdate = true
        expect(rafQueue.size).toBe(1)
      } finally {
        await retryEngine.dispose()
      }
    } finally {
      perfDisposeSpy.mockRestore()
    }
  })

  test('produces GPU timestamp, queue completion, and per-pass perf counters when timestamp tracking is enabled', async () => {
    const canvas = new FakeCanvas()
    let finishQueueWork: (() => void) | null = null
    let finishTimestampResolve: ((ms: number) => void) | null = null
    const timestamps = new Map<string, number>()

    const device = {
      destroy: mock(() => {}),
      queue: {
        onSubmittedWorkDone: mock(
          () =>
            new Promise<void>((resolve) => {
              finishQueueWork = resolve
            }),
        ),
      },
    }

    const inspector = {
      beginRender: mock((_uid: string, _scene: unknown, _camera: unknown, _target: unknown) => {}),
    }

    const resolveTimestampsAsync = mock(
      (_type: string) =>
        new Promise<number>((resolve) => {
          finishTimestampResolve = resolve
        }),
    )

    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      onRender: (scene, camera) => {
        inspector.beginRender('r:1:scene:f1', scene, camera, null)
        inspector.beginRender('r:2:shadow:f1', scene, camera, {
          texture: { name: 'ShadowMap' },
        })
        timestamps.set('r:1:scene:f1', 2.5)
        timestamps.set('r:2:shadow:f1', 1.25)
      },
    })
    Object.assign(renderer, {
      inspector,
      resolveTimestampsAsync,
      backend: {
        isWebGPUBackend: true,
        trackTimestamp: true,
        device,
        timestampQueryPool: { render: { timestamps } },
      },
    })

    const engine = await createViewerEngine({
      canvas: canvas as unknown as HTMLCanvasElement,
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => device,
        }),
      },
      createRenderer: () => renderer as unknown as WebGPURenderer,
      trackTimestamp: true,
      externalLoop: true,
      now: () => nowMs,
      bridgeGlobalDemand: false,
    })
    try {
      nowMs = 100
      engine.step(100)
      expect(resolveTimestampsAsync).toHaveBeenCalledWith(TimestampQuery.RENDER)
      expect(device.queue.onSubmittedWorkDone).toHaveBeenCalledTimes(1)

      nowMs = 104
      finishQueueWork?.()
      finishTimestampResolve?.(3.75)
      await Promise.resolve()
      await Promise.resolve()

      const live = engine.getPerfCounters()
      expect(live.gpuTracked).toBe(true)
      expect(live.gpuMs).toBeCloseTo(3.75)
      expect(live.gpuMaxMs).toBeCloseTo(3.75)
      expect(live.queueMs).toBeCloseTo(4)
      expect(live.queueMaxMs).toBeCloseTo(4)
      expect(live.tracks.find((t) => t.name === 'gpu-scene')?.totalMs).toBeCloseTo(2.5)
      expect(live.tracks.find((t) => t.name === 'gpu-shadow')?.totalMs).toBeCloseTo(1.25)

      // Flushing a 0.5 s window preserves GPU, queue, and per-pass timings in the flushed snapshot.
      nowMs = 700
      engine.step(700)
      const flushed = engine.getPerfCounters()
      expect(flushed.gpuTracked).toBe(true)
      expect(flushed.gpuMs).toBeCloseTo(3.75)
      expect(flushed.queueMs).toBeCloseTo(4)
      expect(flushed.tracks.find((t) => t.name === 'gpu-scene')?.totalMs).toBeCloseTo(2.5)
      expect(flushed.tracks.find((t) => t.name === 'gpu-shadow')?.totalMs).toBeCloseTo(1.25)
    } finally {
      await engine.dispose()
    }
  })

  test('frame CPU includes post phase and draw/triangle counters handle both auto-reset and accumulating renderers', async () => {
    const canvas = new FakeCanvas()

    // Case 1: post phase work is counted in frameMs / frameMaxMs.
    const cpuRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const cpuEngine = await createViewerEngine({
      ...webglOnlyOptions(canvas, cpuRenderer),
      externalLoop: true,
    })
    try {
      cpuEngine.onFrame('post', () => {
        nowMs += 100
      })
      cpuEngine.step()
      const counters = cpuEngine.getPerfCounters()
      expect(counters.frameMs).toBeGreaterThanOrEqual(100)
      expect(counters.frameMaxMs).toBeGreaterThanOrEqual(100)
    } finally {
      await cpuEngine.dispose()
    }

    // Case 2: renderer with autoReset: true that resets info inside render() and draws the same counts every frame.
    const autoResetRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      drawCallsPerFrame: 12,
      trianglesPerFrame: 240,
    })
    autoResetRenderer.info.autoReset = true
    autoResetRenderer.render = mock(() => {
      autoResetRenderer.info.reset()
      autoResetRenderer.info.render.drawCalls += 12
      autoResetRenderer.info.render.triangles += 240
    })

    const autoResetEngine = await createViewerEngine({
      ...webglOnlyOptions(canvas, autoResetRenderer),
      externalLoop: true,
    })
    try {
      for (let i = 0; i < 5; i++) autoResetEngine.step()
      const counters = autoResetEngine.getPerfCounters()
      expect(counters.drawCalls).toBe(12)
      expect(counters.triangles).toBe(240)
    } finally {
      await autoResetEngine.dispose()
    }

    // Case 3: autoReset: false renderer where a custom renderPass resets info and draws the same counts again.
    const customResetRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      drawCallsPerFrame: 12,
      trianglesPerFrame: 240,
    })
    customResetRenderer.info.autoReset = false
    const customResetEngine = await createViewerEngine({
      ...webglOnlyOptions(canvas, customResetRenderer),
      externalLoop: true,
    })
    try {
      customResetEngine.setRenderPass((r) => {
        ;(r as unknown as MockRenderer).info.reset()
        ;(r as unknown as MockRenderer).info.render.drawCalls += 12
        ;(r as unknown as MockRenderer).info.render.triangles += 240
      })
      for (let i = 0; i < 4; i++) customResetEngine.step()
      const counters = customResetEngine.getPerfCounters()
      expect(counters.drawCalls).toBe(12)
      expect(counters.triangles).toBe(240)
    } finally {
      await customResetEngine.dispose()
    }

    // Case 4: accumulating renderer with autoReset: false (never resets) still reports exact per-frame counts.
    const accumRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      drawCallsPerFrame: 12,
      trianglesPerFrame: 240,
    })
    accumRenderer.info.autoReset = false
    const accumEngine = await createViewerEngine({
      ...webglOnlyOptions(canvas, accumRenderer),
      externalLoop: true,
    })
    try {
      for (let i = 0; i < 4; i++) accumEngine.step()
      const counters = accumEngine.getPerfCounters()
      expect(counters.drawCalls).toBe(12)
      expect(counters.triangles).toBe(240)
      // Must not have reset an explicitly autoReset: false renderer behind the caller's back.
      expect(accumRenderer.info.render.drawCalls).toBe(48)
    } finally {
      await accumEngine.dispose()
    }

    // Case 5: multi-pass renderPass on an auto-resetting renderer sums draws across passes.
    const multiPassRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    multiPassRenderer.info.autoReset = true
    const multiPassEngine = await createViewerEngine({
      ...webglOnlyOptions(canvas, multiPassRenderer),
      externalLoop: true,
    })
    try {
      multiPassEngine.setRenderPass((r) => {
        const mockR = r as unknown as MockRenderer
        mockR.info.reset()
        mockR.info.render.drawCalls += 10
        mockR.info.render.triangles += 200
        mockR.info.reset()
        mockR.info.render.drawCalls += 2
        mockR.info.render.triangles += 40
      })
      for (let i = 0; i < 3; i++) multiPassEngine.step()
      const counters = multiPassEngine.getPerfCounters()
      expect(counters.drawCalls).toBe(12)
      expect(counters.triangles).toBe(240)
    } finally {
      await multiPassEngine.dispose()
    }
  })

  test('does not record duplicate GPU samples while a timestamp resolve is still pending', async () => {
    const canvas = new FakeCanvas()
    let pendingResolve: Promise<number> | null = null
    let finishResolve: ((ms: number) => void) | null = null
    let rejectResolve: ((err: Error) => void) | null = null

    // Mirrors Three's WebGPUTimestampQueryPool: calls while a resolve is in flight
    // share the same pending measurement rather than starting a new readback.
    const resolveTimestampsAsync = mock(async (_type: string) => {
      if (!pendingResolve) {
        pendingResolve = new Promise<number>((resolve, reject) => {
          finishResolve = (ms) => {
            pendingResolve = null
            resolve(ms)
          }
          rejectResolve = (err) => {
            pendingResolve = null
            reject(err)
          }
        })
      }
      return pendingResolve
    })

    const renderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    Object.assign(renderer, {
      resolveTimestampsAsync,
      backend: {
        isWebGPUBackend: true,
        trackTimestamp: true,
        device: { destroy: mock(() => {}) },
      },
    })

    const engine = await createViewerEngine({
      canvas: canvas as unknown as HTMLCanvasElement,
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => ({ destroy: mock(() => {}) }),
        }),
      },
      createRenderer: () => renderer as unknown as WebGPURenderer,
      trackTimestamp: true,
      externalLoop: true,
      now: () => nowMs,
      bridgeGlobalDemand: false,
    })
    try {
      // Submit three frames while the first 9 ms measurement is still pending.
      engine.step(100)
      engine.step(116)
      engine.step(132)

      const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

      finishResolve?.(9)
      await flushMicrotasks()

      // Submit a fourth frame that resolves to 3 ms.
      // With one sample per measurement ([9, 3]), average is 6 ms;
      // duplicating the pending measurement ([9, 9, 9, 3]) would bias average to 7.5 ms.
      engine.step(148)
      finishResolve?.(3)
      await flushMicrotasks()

      const counters = engine.getPerfCounters()
      expect(counters.gpuTracked).toBe(true)
      expect(counters.gpuMs).toBeCloseTo(6)
      expect(counters.gpuMaxMs).toBeCloseTo(9)

      // A rejected resolve clears the in-flight guard so later frames can still sample.
      engine.step(164)
      rejectResolve?.(new Error('pool reset'))
      await flushMicrotasks()

      engine.step(180)
      finishResolve?.(12)
      await flushMicrotasks()

      const afterRecovery = engine.getPerfCounters()
      // Samples in window: [9, 3, 12] -> average 8 ms, max 12 ms.
      expect(afterRecovery.gpuMs).toBeCloseTo(8)
      expect(afterRecovery.gpuMaxMs).toBeCloseTo(12)
    } finally {
      await engine.dispose()
    }
  })

  test('telemetry skips wrapping non-writable or getter-only info.reset instead of aborting rendering', async () => {
    const canvas = new FakeCanvas()

    // Case 1: configurable, non-writable own `info.reset`.
    const nonWritableRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      drawCallsPerFrame: 12,
      trianglesPerFrame: 240,
    })
    const nonWritableReset = nonWritableRenderer.info.reset
    Object.defineProperty(nonWritableRenderer.info, 'reset', {
      value: nonWritableReset,
      writable: false,
      configurable: true,
    })

    const engine1 = await createViewerEngine({
      ...webglOnlyOptions(canvas, nonWritableRenderer),
      externalLoop: true,
    })
    try {
      expect(() => engine1.step()).not.toThrow()
      expect(() => engine1.step()).not.toThrow()
      expect(nonWritableRenderer.render).toHaveBeenCalledTimes(2)
      const counters = engine1.getPerfCounters()
      expect(counters.drawCalls).toBe(12)
      expect(counters.triangles).toBe(240)
    } finally {
      await engine1.dispose()
    }

    // Case 2: configurable getter-only own `info.reset`.
    const getterOnlyRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement, {
      drawCallsPerFrame: 7,
      trianglesPerFrame: 140,
    })
    const getterOnlyReset = getterOnlyRenderer.info.reset
    Object.defineProperty(getterOnlyRenderer.info, 'reset', {
      get: () => getterOnlyReset,
      configurable: true,
    })

    const engine2 = await createViewerEngine({
      ...webglOnlyOptions(canvas, getterOnlyRenderer),
      externalLoop: true,
    })
    try {
      expect(() => engine2.step()).not.toThrow()
      expect(() => engine2.step()).not.toThrow()
      expect(getterOnlyRenderer.render).toHaveBeenCalledTimes(2)
      const counters = engine2.getPerfCounters()
      expect(counters.drawCalls).toBe(7)
      expect(counters.triangles).toBe(140)
    } finally {
      await engine2.dispose()
    }

    // Case 3: inherited getter-only `info.reset` on an extensible `info` object.
    const inheritedRenderer = createMockRenderer(canvas as unknown as HTMLCanvasElement)
    const proto = {}
    const inheritedInfo = Object.create(proto) as MockRenderer['info']
    inheritedInfo.autoReset = true
    inheritedInfo.render = { drawCalls: 0, triangles: 0 }
    inheritedInfo.memory = { geometries: 0, textures: 0, total: 0 }
    const inheritedReset = () => {
      inheritedInfo.render.drawCalls = 0
      inheritedInfo.render.triangles = 0
    }
    Object.defineProperty(proto, 'reset', {
      get: () => inheritedReset,
      configurable: true,
    })
    inheritedRenderer.info = inheritedInfo
    inheritedRenderer.render = mock(() => {
      inheritedInfo.render.drawCalls += 5
      inheritedInfo.render.triangles += 100
    })

    const engine3 = await createViewerEngine({
      ...webglOnlyOptions(canvas, inheritedRenderer),
      externalLoop: true,
    })
    try {
      expect(() => engine3.step()).not.toThrow()
      expect(() => engine3.step()).not.toThrow()
      expect(inheritedRenderer.render).toHaveBeenCalledTimes(2)
      const counters = engine3.getPerfCounters()
      expect(counters.drawCalls).toBe(5)
      expect(counters.triangles).toBe(100)
    } finally {
      await engine3.dispose()
    }
  })
})

test('perf engine frames settle without timestamps and drain trailing query batches independently', () => {
  const script = `
    globalThis.window = Object.assign(new EventTarget(), { location: { search: '?perf' }, devicePixelRatio: 1 });
    globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    let now = 0; performance.now = () => now;
    const raf = []; globalThis.requestAnimationFrame = fn => (raf.push(fn), raf.length);
    globalThis.cancelAnimationFrame = () => {};
    console.log = () => {};
    const assert = (ok, why) => { if (!ok) throw Error(why); };
    const { createViewerEngine } = await import('./viewer-engine.ts');
    const actions = await import('../lib/perf-actions.ts');
    const timing = await import('../lib/gpu-pass-timing.ts');
    const canvas = Object.assign(new EventTarget(), { clientWidth: 800, clientHeight: 600, getContext: () => ({}) });
    const timestamps = new Map(); const queryOffsets = new Map();
    const resolves = [];
    const inspector = { beginRender() {} };
    const device = { destroy() {}, queue: { onSubmittedWorkDone: () => Promise.resolve() } };
    let frame = 0;
    const renderer = {
      domElement: canvas, init: async () => {}, dispose: async () => {}, setSize() {}, setPixelRatio() {},
      shadowMap: { enabled: false },
      info: { autoReset: false, render: { drawCalls: 0, triangles: 0 }, memory: {}, reset() {} },
      inspector,
      backend: { isWebGPUBackend: true, trackTimestamp: true, device, timestampQueryPool: { render: { timestamps, queryOffsets } } },
      render(scene, camera) { const uid = 'r:1:scene:f' + (++frame); inspector.beginRender(uid, scene, camera, null); queryOffsets.set(uid, 0); },
      resolveTimestampsAsync() {
        const ids = [...queryOffsets.keys()]; queryOffsets.clear();
        return new Promise(resolve => resolves.push(() => { timestamps.clear(); ids.forEach(id => timestamps.set(id, 2)); resolve(0); }));
      },
    };
    const engine = await createViewerEngine({ canvas, gpu: { requestAdapter: async () => ({ requestDevice: async () => device }) },
      createRenderer: () => renderer, trackTimestamp: true, externalLoop: true, now: () => now, bridgeGlobalDemand: false });
    const microtasks = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
    actions.beginPerfAction('move'); actions.commitPerfAction();
    engine.onFrame('render', () => actions.notifyPerfActionFrame(0, 0));
    now = 20; engine.step(now);
    now = 40; engine.step(now);
    // Offscreen work between draws must not become part of the final engine draw.
    inspector.beginRender('r:99:offscreen:f99', {}, {}, null);
    await microtasks(); raf.splice(0).forEach(fn => fn());
    assert(actions.readPerfActionReceipts()[0]?.outcome === 'settled', 'engine fence did not settle without timestamps');
    assert(resolves.length === 1, 'overlapping resolves');
    resolves.shift()(); await microtasks();
    assert(resolves.length === 1, 'queued final frame was stranded');
    resolves.shift()(); await microtasks();
    const frames = timing.readGpuFrameSamples();
    assert(frames.length === 2, 'engine timing hooks lost frames');
    assert(frames.every(f => f.passCount === 1 && f.sumMs === 2), 'offscreen pass contaminated engine frames');
    assert(actions.readPerfActionReceipts()[0].gpuFrames.length === 2, 'late timing absent from receipt snapshot');
    await engine.dispose();
    assert(timing.gpuFrameDiagnostics().incompleteFrames === 0, 'dispose leaked frame attribution');
  `
  const result = Bun.spawnSync([process.execPath, '-e', script], {
    cwd: import.meta.dir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) throw Error(result.stderr.toString())
})

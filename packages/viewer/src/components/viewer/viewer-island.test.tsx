import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { useInteractive, useScene } from '@pascal-app/core'
import { CameraControlsImpl } from '@react-three/drei'
import { type RootState, useFrame, useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { useEffect, useMemo } from 'react'
import * as THREE from 'three'
import type { EngineRenderMode } from '../../engine'
import { FRAME_SETTLE_MS, holdViewerFrames, requestViewerFrame } from '../../lib/frame-demand'
import useViewer from '../../store/use-viewer'
import { createTestEngine } from './__tests__/test-engine'
import { VIEWER_WAKE_SOURCES, ViewerIsland } from './viewer-island'

// A hand-driven rAF and clock: the test decides when each animation frame fires.
let now = 0
let nextId = 1
const queued = new Map<number, FrameRequestCallback>()
const globals = globalThis as Record<string, unknown>
const saved: Record<string, unknown> = {}
let cleanup: (() => Promise<void>) | null = null
let nowSpy: ReturnType<typeof spyOn> | null = null

function stub(name: string, value: unknown) {
  saved[name] = globals[name]
  globals[name] = value
}

beforeEach(() => {
  now = 0
  queued.clear()
  stub('requestAnimationFrame', (callback: FrameRequestCallback) => {
    queued.set(nextId, callback)
    return nextId++
  })
  stub('cancelAnimationFrame', (id: number) => queued.delete(id))
  if (!globals.window) stub('window', globalThis)
  if (!globals.document)
    stub('document', {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    })
  // camera-controls sizes its (absent) element with one.
  if (!globals.DOMRect) stub('DOMRect', class {})
  nowSpy = spyOn(performance, 'now').mockImplementation(() => now)
})

afterEach(async () => {
  await cleanup?.()
  cleanup = null
  useViewer.getState().setHoveredId(null)
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete globals[name]
    else globals[name] = value
    delete saved[name]
  }
  nowSpy?.mockRestore()
  nowSpy = null
})

/** Fires animation frames every 20 ms up to `until`. */
function runFrames(until: number) {
  while (now < until) {
    now += 20
    const callbacks = [...queued.values()]
    queued.clear()
    for (const callback of callbacks) callback(now)
  }
}
const settle = () => runFrames(now + FRAME_SETTLE_MS + 200)

let drawn = 0
let islandGlRenders = 0
let islandState: (() => RootState) | null = null
function CaptureStore() {
  const gl = useThree((state) => state.gl)
  islandState = useThree((state) => state.get)
  useFrame(() => {
    drawn++
  })
  useEffect(() => {
    const render = gl.render.bind(gl)
    gl.render = (...args: Parameters<typeof gl.render>) => {
      islandGlRenders++
      return render(...args)
    }
  }, [gl])
  return null
}

async function mount(renderMode: EngineRenderMode, children: React.ReactNode = null) {
  drawn = 0
  islandGlRenders = 0
  const { engine, renderer } = await createTestEngine({
    renderMode,
    maxFps: 50,
    now: () => now,
    wakeSources: VIEWER_WAKE_SOURCES,
  })
  const tree = await create(
    <ViewerIsland drivesFrames engine={engine}>
      <CaptureStore />
      {children}
    </ViewerIsland>,
  )
  cleanup = async () => {
    await tree.unmount()
    await engine.dispose()
  }
  return { engine, renderer }
}

test('each engine frame advances the island once and draws once, never through R3F', async () => {
  const { renderer } = await mount('continuous')
  runFrames(1000)
  expect(drawn).toBeGreaterThan(40)
  expect(renderer.renders).toBe(drawn)
  expect(islandGlRenders).toBe(0)
})

test('an on-demand island rests after settling; requests, store, invalidate, DPR and holds wake it', async () => {
  const { engine } = await mount('on-demand')
  settle()
  const settled = drawn
  runFrames(now + 5000)
  expect(drawn).toBe(settled)
  const release = holdViewerFrames('test')
  runFrames(now + 10_000)
  expect(queued.size).toBe(1)
  release()
  settle()
  for (const wake of [
    () => requestViewerFrame('test'),
    () => useViewer.getState().setHoveredId('wall_wake' as never),
    () => islandState!().invalidate(),
    // A pixel-ratio change with the same CSS size.
    () => islandState!().setDpr(1.25),
  ]) {
    const before = drawn
    await act(async () => wake())
    expect(queued.size).toBe(1)
    settle()
    expect(drawn).toBeGreaterThan(before)
    expect(queued.size).toBe(0)
  }
  expect(engine.pixelRatio).toBe(1.25)
})

CameraControlsImpl.install({ THREE })

let controls: CameraControlsImpl | null = null
/** What drei's `<CameraControls makeDefault>` does, without a DOM: default controls updated each frame. */
function DefaultCameraControls() {
  const camera = useThree((state) => state.camera)
  const set = useThree((state) => state.set)
  const instance = useMemo(() => new CameraControlsImpl(camera), [camera])
  useEffect(() => {
    controls = instance
    set({ controls: instance as never })
    return () => set({ controls: null })
  }, [instance, set])
  useFrame((_, delta) => {
    instance.update(delta)
  }, -1)
  return null
}

test('the island hands the engine its camera; a camera move from code wakes it', async () => {
  const { engine, renderer } = await mount('on-demand', <DefaultCameraControls />)
  expect(engine.camera).toBe(controls!.camera)
  settle()
  // An instant move, no input: the controls dispatch nothing until update() runs in a frame.
  const before = renderer.renders
  void controls!.rotateTo(Math.PI / 3, Math.PI / 3, false)
  expect(queued.size).toBe(1)
  runFrames(now + 100)
  expect(renderer.renders).toBeGreaterThan(before)
  expect(controls!.azimuthAngle).toBeCloseTo(Math.PI / 3)
  settle()
  expect(queued.size).toBe(0)
})

test('useInteractive wakes use interactive-hydration while hydrationToken is active without breaking coldFrame', async () => {
  const previousToken = useScene.getState().hydrationToken
  const token = {}
  let hydratingEnabled = false
  try {
    useScene.setState({ hydrationToken: token })
    const { engine } = await mount('on-demand')
    const stopBuild = engine.onFrame('build', () => {
      if (!hydratingEnabled) return
      const budget = engine.frameBudget
      if (budget?.borrowColdSlice(() => useScene.getState())) {
        budget.allowColdBuild(true)
      }
    })
    try {
      settle()
      const beforeHydrationWakes = engine.getPerfCounters().frameDemand.wakes
      useInteractive.getState().setMechanism('item_hydration_wake' as never, true)
      expect(queued.size).toBe(1)
      const afterHydrationWakes = engine.getPerfCounters().frameDemand.wakes
      expect(afterHydrationWakes['interactive-hydration']).toBe(
        (beforeHydrationWakes['interactive-hydration'] ?? 0) + 1,
      )
      expect(afterHydrationWakes.interactive ?? 0).toBe(beforeHydrationWakes.interactive ?? 0)

      hydratingEnabled = true
      runFrames(now + 40)
      expect(engine.workBudget.coldFrame).toBe(true)

      useInteractive.getState().setMechanism('item_hydration_wake' as never, false)
      runFrames(now + 20)
      expect(engine.workBudget.coldFrame).toBe(true)

      hydratingEnabled = false
      useScene.setState({ hydrationToken: null })
      settle()

      const beforeInteractiveWakes = engine.getPerfCounters().frameDemand.wakes
      useInteractive.getState().setMechanism('item_hydration_wake' as never, true)
      expect(queued.size).toBe(1)
      const afterInteractiveWakes = engine.getPerfCounters().frameDemand.wakes
      expect(afterInteractiveWakes.interactive).toBe((beforeInteractiveWakes.interactive ?? 0) + 1)
      runFrames(now + 20)
      expect(engine.workBudget.coldFrame).toBe(false)
    } finally {
      stopBuild()
    }
  } finally {
    useScene.setState({ hydrationToken: previousToken })
    useInteractive.getState().removeMechanism('item_hydration_wake' as never)
  }
})

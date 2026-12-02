import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { CameraControlsImpl } from '@react-three/drei'
import { type RootState, useFrame, useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { Activity, useEffect, useMemo } from 'react'
import * as THREE from 'three'
import type { EngineRenderMode, ViewerEngine } from '../../engine'
import {
  afterNextViewerFrame,
  FRAME_SETTLE_MS,
  holdViewerFrames,
  requestViewerFrame,
} from '../../lib/frame-demand'
import useViewer from '../../store/use-viewer'
import { createTestEngine, type TestRenderer } from './__tests__/test-engine'
import { VIEWER_WAKE_SOURCES, ViewerIsland } from './viewer-island'

// A hand-driven rAF and clock: the test decides when each animation frame fires.
let now = 0
let nextId = 1
const queued = new Map<number, FrameRequestCallback>()
const globals = globalThis as Record<string, unknown>
const saved: Record<string, unknown> = {}

function stub(name: string, value: unknown) {
  saved[name] = globals[name]
  globals[name] = value
}

beforeEach(() => {
  now = 0
  queued.clear()
  stub('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextId++
    queued.set(id, callback)
    return id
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
  if (!globals.DOMRect)
    stub(
      'DOMRect',
      class {
        constructor(
          public x = 0,
          public y = 0,
          public width = 0,
          public height = 0,
        ) {}
      },
    )
  spyOn(performance, 'now').mockImplementation(() => now)
})

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete globals[name]
    else globals[name] = value
  }
  for (const name of Object.keys(saved)) delete saved[name]
  ;(performance.now as unknown as { mockRestore: () => void }).mockRestore()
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

let drawn = 0
function CountFrames() {
  useFrame(() => {
    drawn++
  })
  return null
}

let invalidate: (() => void) | null = null
let islandGlRenders = 0
let islandState: (() => RootState) | null = null
function CaptureStore() {
  const current = useThree((state) => state.invalidate)
  const gl = useThree((state) => state.gl)
  islandState = useThree((state) => state.get)
  useEffect(() => {
    invalidate = current
  }, [current])
  useEffect(() => {
    const render = gl.render.bind(gl)
    gl.render = (...args: Parameters<typeof gl.render>) => {
      islandGlRenders++
      return render(...args)
    }
  }, [gl])
  return null
}

async function mount(
  renderMode: EngineRenderMode,
  children: React.ReactNode = null,
  { drivesFrames = true, hidden = false }: { drivesFrames?: boolean; hidden?: boolean } = {},
) {
  drawn = 0
  islandGlRenders = 0
  const { engine, renderer } = await createTestEngine({
    renderMode,
    maxFps: 50,
    wakeSources: VIEWER_WAKE_SOURCES,
  })
  // The host bridges its own <Activity> into the island's root; here it wraps the island directly.
  const island = (isHidden: boolean) => (
    <Activity mode={isHidden ? 'hidden' : 'visible'}>
      <ViewerIsland drivesFrames={drivesFrames} engine={engine}>
        <CountFrames />
        <CaptureStore />
        {children}
      </ViewerIsland>
    </Activity>
  )
  const tree = await create(island(hidden))
  return {
    engine,
    renderer,
    setHidden: (isHidden: boolean) => tree.update(island(isHidden)),
    async unmount() {
      await tree.unmount()
      await engine.dispose()
    },
  }
}

test('each engine frame advances the island once and draws once, never through R3F', async () => {
  const { renderer, unmount } = await mount('continuous')
  try {
    const before = { drawn, renders: renderer.renders }
    runFrames(1000)
    const frames = drawn - before.drawn
    expect(frames).toBeGreaterThan(40)
    expect(renderer.renders - before.renders).toBe(frames)
    expect(islandGlRenders).toBe(0)
  } finally {
    await unmount()
  }
})

test('an on-demand island draws for the settle period, then rests with nothing scheduled', async () => {
  const { unmount } = await mount('on-demand')
  try {
    runFrames(FRAME_SETTLE_MS + 200)
    const settled = drawn
    expect(settled).toBeGreaterThan(0)
    expect(queued.size).toBe(0)
    runFrames(now + 5000)
    expect(drawn).toBe(settled)
  } finally {
    await unmount()
  }
})

test('requests, store changes and R3F invalidate wake a resting island', async () => {
  const { unmount } = await mount('on-demand')
  try {
    runFrames(FRAME_SETTLE_MS + 200)
    for (const wake of [
      () => requestViewerFrame('test'),
      () => useViewer.getState().setHoveredId('wall_wake' as never),
      () => invalidate?.(),
    ]) {
      const before = drawn
      await act(async () => wake())
      expect(queued.size).toBe(1)
      runFrames(now + FRAME_SETTLE_MS + 200)
      expect(drawn).toBeGreaterThan(before)
      expect(queued.size).toBe(0)
    }
  } finally {
    useViewer.getState().setHoveredId(null)
    await unmount()
  }
})

test('a hold keeps an on-demand island drawing until released', async () => {
  const { unmount } = await mount('on-demand')
  try {
    runFrames(FRAME_SETTLE_MS + 200)
    const release = holdViewerFrames('test')
    runFrames(now + 10_000)
    expect(queued.size).toBe(1)
    release()
    runFrames(now + FRAME_SETTLE_MS + 200)
    expect(queued.size).toBe(0)
  } finally {
    await unmount()
  }
})

test('after-frame work runs once the frame has drawn', async () => {
  const { renderer, unmount } = await mount('on-demand')
  try {
    runFrames(FRAME_SETTLE_MS + 200)
    let rendersAtCallback = -1
    const rendersBefore = renderer.renders
    afterNextViewerFrame(() => {
      rendersAtCallback = renderer.renders
    })
    runFrames(now + 20)
    expect(rendersAtCallback).toBe(rendersBefore + 1)
  } finally {
    await unmount()
  }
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
    return () => {
      set({ controls: null })
      controls = null
    }
  }, [instance, set])
  useFrame((_, delta) => {
    instance.update(delta)
  }, -1)
  return null
}

test('the island hands the engine its camera, and a camera move from code wakes it until the controls rest', async () => {
  let engine: ViewerEngine | null = null
  let renderer: TestRenderer | null = null
  const mounted = await mount('on-demand', <DefaultCameraControls />)
  engine = mounted.engine
  renderer = mounted.renderer
  try {
    expect(engine.camera).toBe(controls!.camera)
    runFrames(FRAME_SETTLE_MS + 200)
    expect(queued.size).toBe(0)

    // An instant move, no input: the controls dispatch nothing until update() runs in a frame.
    const before = renderer.renders
    void controls!.rotateTo(Math.PI / 3, Math.PI / 3, false)
    expect(queued.size).toBe(1)
    runFrames(now + 100)
    expect(renderer.renders).toBeGreaterThan(before)
    expect(controls!.azimuthAngle).toBeCloseTo(Math.PI / 3)
    runFrames(now + FRAME_SETTLE_MS + 200)
    expect(queued.size).toBe(0)

    // A transition keeps drawing until the controls rest, however long its smoothing takes.
    controls!.smoothTime = 5
    let rested = false
    void controls!.rotateTo(0, Math.PI / 2, true).then(() => {
      rested = true
    })
    expect(queued.size).toBe(1)
    runFrames(now + FRAME_SETTLE_MS * 4)
    expect(queued.size).toBe(1)
    runFrames(now + 120_000)
    await Promise.resolve()
    expect(rested).toBe(true)
    expect(queued.size).toBe(0)
  } finally {
    await mounted.unmount()
  }
})

test('a pixel-ratio change with the same CSS size reaches the engine and wakes a resting island', async () => {
  const { engine, unmount } = await mount('on-demand')
  try {
    runFrames(FRAME_SETTLE_MS + 200)
    expect(queued.size).toBe(0)
    await act(async () => islandState!().setDpr(1.25))
    expect(engine.pixelRatio).toBe(1.25)
    expect(queued.size).toBe(1)
  } finally {
    await unmount()
  }
})

test('a hidden island delivers no frames, and frames resume when it shows again', async () => {
  const { engine, renderer, setHidden, unmount } = await mount('continuous')
  try {
    runFrames(200)
    expect(renderer.renders).toBeGreaterThan(0)
    await act(async () => setHidden(true))
    const hiddenAt = { drawn, renders: renderer.renders }
    runFrames(now + 1000)
    expect(drawn).toBe(hiddenAt.drawn)
    expect(renderer.renders).toBe(hiddenAt.renders)
    expect(engine.getFrameDemandState().mode).toBeNull()
    await act(async () => setHidden(false))
    runFrames(now + 200)
    expect(renderer.renders).toBeGreaterThan(hiddenAt.renders)
  } finally {
    await unmount()
  }
})

test('an externally driven (immersive) frame drains after-frame work', async () => {
  const { unmount } = await mount('continuous', null, { drivesFrames: false })
  try {
    let ran = 0
    afterNextViewerFrame(() => {
      ran++
    })
    islandState!().advance(1, true)
    expect(ran).toBe(1)
  } finally {
    await unmount()
  }
})

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { useFrame, useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { useEffect } from 'react'
import { FRAME_SETTLE_MS, holdViewerFrames, requestViewerFrame } from '../../lib/frame-demand'
import useViewer from '../../store/use-viewer'
import FrameLimiter from './frame-limiter'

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

/** Fires animation frames every 20 ms up to `until`; returns how many were queued. */
function runFrames(until: number) {
  let fired = 0
  while (now < until) {
    now += 20
    const callbacks = [...queued.values()]
    queued.clear()
    for (const callback of callbacks) callback(now)
    fired += callbacks.length
  }
  return fired
}

let drawn = 0
function CountFrames() {
  useFrame(() => {
    drawn++
  })
  return null
}

let invalidate: (() => void) | null = null
function CaptureInvalidate() {
  const current = useThree((state) => state.invalidate)
  useEffect(() => {
    invalidate = current
  }, [current])
  return null
}

async function mount(onDemand: boolean) {
  drawn = 0
  return create(
    <>
      <FrameLimiter fps={50} onDemand={onDemand} />
      <CountFrames />
      <CaptureInvalidate />
    </>,
  )
}

test('an on-demand loop draws for the settle period after mounting, then rests', async () => {
  const renderer = await mount(true)
  try {
    runFrames(FRAME_SETTLE_MS + 200)
    const settled = drawn
    expect(settled).toBeGreaterThan(0)
    expect(queued.size).toBe(0)
    // Idle: no animation frame is even scheduled, so nothing is drawn.
    runFrames(now + 5000)
    expect(drawn).toBe(settled)
  } finally {
    await renderer.unmount()
  }
})

test('requests, store changes and R3F invalidate wake a resting loop', async () => {
  const renderer = await mount(true)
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
    await renderer.unmount()
  }
})

test('a hold keeps an on-demand loop drawing until released', async () => {
  const renderer = await mount(true)
  try {
    runFrames(FRAME_SETTLE_MS + 200)
    const release = holdViewerFrames('test')
    runFrames(now + 10_000)
    expect(queued.size).toBe(1)
    release()
    runFrames(now + FRAME_SETTLE_MS + 200)
    expect(queued.size).toBe(0)
  } finally {
    await renderer.unmount()
  }
})

test('a continuous loop never rests', async () => {
  const renderer = await mount(false)
  try {
    runFrames(10_000)
    expect(queued.size).toBe(1)
    expect(drawn).toBeGreaterThan(400)
  } finally {
    await renderer.unmount()
  }
})

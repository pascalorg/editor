import { describe, expect, spyOn, test } from 'bun:test'
import { SiteNode, sceneRegistry, useScene } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { Group } from 'three'
import { pendingFrameWork, pendingSceneBuildCount, SceneReadyTracker } from '../components/viewer'
import * as roofBuilds from '../systems/roof/roof-system'
import {
  isOverflowPercentile,
  percentileFromHistogram,
  VIEWPORT_FRAME_INTERVAL_EDGES_MS,
  type ViewportContextEvent,
  type ViewportLoadEvent,
  type ViewportTelemetryEvent,
  type ViewportWindowEvent,
} from '../telemetry'
import { PERF_OVERLAY_ENABLED } from './gpu-perf'
import { pendingSceneWork, scenePendingWork } from './perf-pending-work'
import { createViewportBuildProbe } from './viewport-build-probe'
import {
  type ViewportInputOptions,
  type ViewportRenderCounters,
  ViewportTelemetryCollector,
} from './viewport-telemetry'

const FRAME_EDGES = VIEWPORT_FRAME_INTERVAL_EDGES_MS
const stillCamera = () => ({
  position: { x: 0, y: 0, z: 0 },
  quaternion: { x: 0, y: 0, z: 0, w: 1 },
  zoom: 1,
})
const loads = (events: ViewportTelemetryEvent[]) =>
  events.filter((event): event is ViewportLoadEvent => event.type === 'viewport_load')

/** A collector on a hand-driven clock, mounted, visible and rendering. */
function mount(renderCounters: () => ViewportRenderCounters = () => null) {
  const events: ViewportTelemetryEvent[] = []
  const clock = { now: 0 }
  const dirty = new Set<string>()
  const scene = { dirty, dirtyNodes: dirty, nodes: {} as Record<string, object> }
  const always = () => true
  const builds = createViewportBuildProbe(
    () => scene,
    () => false,
    always,
  )
  const camera = stillCamera()
  const collector = new ViewportTelemetryCollector({
    emit: (event) => events.push(event),
    now: () => clock.now,
    sample: () => ({ nodeCount: 42, quality: 'high', drawingBuffer: [1600, 1000] }),
    renderCounters,
    buildBaseline: builds.baseline,
    buildsPendingSince: builds.pendingSince,
    buildsFrameStart: builds.frameStart,
  })
  collector.start(true)
  collector.setDelivering(true)
  const frame = (at: number, moving = false, work = 0, during?: () => void) => {
    clock.now = at
    collector.frameStart()
    if (moving) camera.position.x += 0.1
    during?.()
    clock.now = at + work
    collector.frameEnd(at, camera)
  }
  const move = (from: number, count: number, step = 20) => {
    for (let i = 0; i < count; i++) frame(from + i * step, true)
    return from + (count - 1) * step
  }
  let tokens = 0
  const begin = (kind: string, at: number, options?: ViewportInputOptions) => {
    clock.now = at
    collector.beginInput(++tokens, kind, at, options)
    return tokens
  }
  const input = (kind: string, at: number) => collector.commitInput(begin(kind, at), at)
  const windows = () =>
    events.filter((event): event is ViewportWindowEvent => event.type === 'viewport_window')
  const only = () => {
    collector.stop()
    expect(windows()).toHaveLength(1)
    return windows()[0]!
  }
  return { begin, clock, collector, events, frame, input, move, only, scene, windows }
}

describe('window aggregates', () => {
  test('a window goes out after 60 s of visible time, with what the host needs to merge it', () => {
    const { frame, move, windows } = mount()
    move(0, 20)
    frame(59_999)
    expect(windows()).toHaveLength(0)
    frame(60_000)
    expect(windows()[0]).toMatchObject({
      type: 'viewport_window',
      flush_reason: 'interval',
      visible_ms: 60_000,
      moving_frames: 19,
      slow_frame_threshold_ms: 50,
      input_delay_samples: 0,
      node_count: 42,
    })
  })

  test('windows merge by summing bins; the overflow bin is "more than the last edge"', () => {
    const fast = mount()
    fast.move(0, 31, 16)
    const slow = mount()
    slow.move(0, 11, 100)
    const a = fast.only().frame_interval_histogram
    const b = slow.only().frame_interval_histogram
    const merged = a.map((count, bin) => count + b[bin]!)
    // 30 intervals of 16 ms and 10 of 100 ms.
    expect(percentileFromHistogram(merged, FRAME_EDGES, 0.5)).toBe(17)
    expect(percentileFromHistogram(merged, FRAME_EDGES, 0.95)).toBe(100)

    const counts = new Array(FRAME_EDGES.length + 1).fill(0)
    counts[FRAME_EDGES.length - 1] = 3
    counts[FRAME_EDGES.length] = 30
    expect(percentileFromHistogram(counts, FRAME_EDGES, 0.5)).toBe(1500)
    expect(isOverflowPercentile(counts, FRAME_EDGES, 0.5)).toBe(true)
  })

  test('inside a gesture only frames after a preview update move: a held pointer is idle', () => {
    const { collector, frame, only } = mount()
    for (let i = 0; i < 515; i++) {
      // Dragged for 12 frames, held for ten seconds, then moved again for 3.
      if (i < 12 || i >= 512) collector.pulse()
      frame(i * 20)
    }
    expect(only()).toMatchObject({ moving_frames: 11 + 2, moving_ms: 13 * 20 })
  })

  test('a frame is slow against the frame cap: a software renderer at its 20 fps cap is not', () => {
    const capped = mount()
    capped.collector.setFrameCap(20)
    capped.move(0, 11, 50)
    capped.move(1000, 2, 80)
    const atCap = capped.only()
    expect(atCap.slow_frame_threshold_ms).toBe(75)
    expect(atCap.slow_frame_ratio).toBeCloseTo(2 / 12, 3)
  })

  test('counter resets between frames lose no draws; each window averages its frames', () => {
    const counters = { drawCalls: 0, triangles: 0 }
    const { frame, input, windows } = mount(() => counters)
    for (let window = 0; window < 2; window++) {
      const from = window * 60_000
      input('select', from + 1)
      for (let i = 1; i <= 3000; i++) {
        if (i % 2 === 0) Object.assign(counters, { drawCalls: 0, triangles: 0 })
        frame(from + i * 20, false, 0, () => {
          counters.drawCalls += (window + 1) * 100
          counters.triangles += (window + 1) * 30_000
        })
      }
    }
    expect(windows().map(({ draw_calls, triangles }) => [draw_calls, triangles])).toEqual([
      [100, 30_000],
      [200, 60_000],
    ])
  })
})

describe('input to change', () => {
  test('an input resolves at the end of the first frame that started after its commit', () => {
    const { collector, frame, begin, only } = mount()
    frame(0)
    const token = begin('undo', 100)
    collector.commitInput(token, 130)
    frame(140, false, 6)
    frame(160)
    expect(only()).toMatchObject({
      input_delay_samples: 1,
      input_delay_max_ms: 46,
      unresolved_inputs: 0,
      input_kinds: { undo: 1 },
    })
  })

  test.each([
    ['a node the edit dirtied', false],
    ['an already-dirty node the edit replaced', true],
  ])('%s delays the sample until it is built before a frame starts', (_name, preDirty) => {
    const { collector, frame, begin, only, scene } = mount()
    if (preDirty) {
      scene.dirty.add('slab_1')
      scene.nodes.slab_1 = { height: 1 }
    }
    const token = begin('resize', 100)
    scene.dirty.add('slab_1')
    scene.nodes.slab_1 = { height: 2 }
    collector.commitInput(token, 105)
    // This frame renders first and rebuilds after: it still shows the old surface.
    frame(120, false, 9, () => scene.dirty.delete('slab_1'))
    frame(140, false, 4)
    expect(only()).toMatchObject({ input_delay_samples: 1, input_delay_max_ms: 44 })
  })

  test('a rebuild past the 5 s cap, or an event six seconds stale, is late rather than timed', () => {
    const slow = mount()
    slow.frame(0)
    const token = slow.begin('move', 100)
    slow.scene.dirty.add('wall_1')
    slow.collector.commitInput(token, 100)
    for (let at = 120; at <= 5200; at += 20) slow.frame(at)
    slow.scene.dirty.delete('wall_1')
    slow.frame(5220)
    expect(slow.only()).toMatchObject({ input_delay_samples: 0, late_inputs: 1 })

    const blocked = mount()
    blocked.frame(6000)
    // The main thread was blocked: the handler of a click stamped 100 only runs now.
    blocked.clock.now = 6100
    blocked.collector.beginInput(1, 'delete', 100)
    blocked.collector.commitInput(1, 6100)
    blocked.frame(6120)
    expect(blocked.only()).toMatchObject({ input_delay_samples: 0, late_inputs: 1 })
  })
})

describe('interruptions', () => {
  test('hiding the page sends the window early and breaks the run; pagehide after it sends nothing', () => {
    const { clock, collector, frame, input, move, windows } = mount()
    const last = move(0, 12)
    input('delete', last + 5)
    clock.now = last + 10
    collector.setVisible(false)
    collector.pageHide()
    clock.now = last + 3000
    collector.setVisible(true)
    frame(last + 3020, true)
    frame(last + 3040, true)
    collector.stop()
    expect(windows()).toHaveLength(1)
    expect(windows()[0]).toMatchObject({
      flush_reason: 'hidden',
      visible_ms: last + 10,
      moving_frames: 11,
      interrupted_inputs: 1,
      input_delay_samples: 0,
    })
  })

  test.each(['hidden', 'paused', 'pagehide', 'unmount'] as const)(
    'an uncommitted paint stays a no-op on %s before its next frame',
    (interrupt) => {
      const { collector, begin, input, frame, only } = mount()
      input('select', 10)
      frame(20)
      begin('paint', 30)
      if (interrupt === 'hidden') collector.setVisible(false)
      if (interrupt === 'paused') collector.setDelivering(false)
      if (interrupt === 'pagehide') collector.pageHide()
      expect(only()).toMatchObject({ noop_inputs: 1, interrupted_inputs: 0 })
    },
  )
})

describe('scene load', () => {
  test('one load per scene identity, timed from the mount, with a hidden page noted', () => {
    const { clock, collector, events } = mount()
    // The host mounts the viewer on an empty store, which settles at once.
    collector.sceneLoading(0, 0)
    clock.now = 40
    collector.sceneReady(false, 0)
    clock.now = 900
    collector.sceneLoading(1)
    collector.rendererReady({}, { backend: 'webgpu' } as ViewportContextEvent)
    clock.now = 1800
    collector.sceneReady(false, 1200)
    collector.sceneLoading(1)
    collector.sceneReady(false, 1200)
    clock.now = 10_000
    collector.sceneLoading(2)
    collector.setVisible(false)
    collector.setVisible(true)
    clock.now = 13_500
    collector.sceneReady(true, 30_000)
    expect(loads(events)).toEqual([
      expect.objectContaining({ ready_ms: 1800, node_count: 1200, backend: 'webgpu' }),
      expect.objectContaining({ ready_ms: 3500, timed_out: true, hidden_during_load: true }),
    ])
  })

  test('queued roof shells delay readiness after dirty marks clear', async () => {
    const previous = useScene.getState()
    const realNow = performance.now
    const globals = globalThis as Record<string, unknown>
    const previousAct = globals.IS_REACT_ACT_ENVIRONMENT
    globals.IS_REACT_ACT_ENVIRONMENT = true
    globalThis.cancelAnimationFrame ??= () => {}
    const site = SiteNode.parse({})
    const { collector, clock, events } = mount()
    const roof = { pending: true }
    const probe = spyOn(roofBuilds, 'hasPendingRoofMerges').mockImplementation(() => roof.pending)
    const ready: boolean[] = []
    performance.now = () => clock.now
    useScene.setState({ nodes: { [site.id]: site }, rootNodeIds: [site.id], dirtyNodes: new Set() })
    sceneRegistry.nodes.set(site.id, new Group())
    const renderer = await create(
      createElement(SceneReadyTracker, {
        sceneReadyKey: 'a',
        onSceneReadyChange: (value: boolean) => ready.push(value),
        telemetry: collector,
      }),
    )
    try {
      await renderer.advanceFrames(3, 0.02)
      expect(ready).toEqual([false])
      expect(loads(events)).toHaveLength(0)
      clock.now = 200
      roof.pending = false
      await renderer.advanceFrames(2, 0.02)
      expect(ready).toEqual([false, true])
      expect(loads(events)).toEqual([expect.objectContaining({ ready_ms: 200, timed_out: false })])
    } finally {
      await renderer.unmount()
      collector.stop()
      probe.mockRestore()
      sceneRegistry.nodes.delete(site.id)
      useScene.setState(previous, true)
      performance.now = realNow
      globals.IS_REACT_ACT_ENVIRONMENT = previousAct
    }
  })
})

test('production readiness and capture counts wait for pending scene work without telemetry', async () => {
  expect(PERF_OVERLAY_ENABLED).toBe(false)
  const previous = useScene.getState()
  const site = SiteNode.parse({})
  useScene.setState({ nodes: { [site.id]: site }, rootNodeIds: [site.id], dirtyNodes: new Set() })
  sceneRegistry.nodes.set(site.id, new Group())
  globalThis.cancelAnimationFrame ??= () => {}
  const globals = globalThis as Record<string, unknown>
  const previousAct = globals.IS_REACT_ACT_ENVIRONMENT
  globals.IS_REACT_ACT_ENVIRONMENT = true
  const pending = pendingSceneWork('treatment-test')
  pending.set(true)
  pending.set(true)
  expect(scenePendingWork.size).toBe(1)
  const ready: boolean[] = []
  const renderer = await create(
    createElement(SceneReadyTracker, {
      sceneReadyKey: 'treatments',
      onSceneReadyChange: (value: boolean) => ready.push(value),
    }),
  )
  try {
    expect(pendingSceneBuildCount()).toBeGreaterThan(0)
    expect(pendingFrameWork()).toBeGreaterThan(0)
    await renderer.advanceFrames(200, 0.02)
    expect(ready).toEqual([false])
    pending.set(false)
    expect(pendingSceneBuildCount()).toBe(0)
    await renderer.advanceFrames(2, 0.02)
    expect(ready).toEqual([false, true])
  } finally {
    pending.set(false)
    await renderer.unmount()
    globals.IS_REACT_ACT_ENVIRONMENT = previousAct
    sceneRegistry.nodes.delete(site.id)
    useScene.setState(previous, true)
  }
})
